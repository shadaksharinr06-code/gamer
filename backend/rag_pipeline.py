import os
import io
import csv
import re
import json
from typing import List, Tuple, Dict, Any, Optional
from datetime import datetime, date

from pypdf import PdfReader
import docx

try:
    import pandas as pd
    HAS_PANDAS = True
except Exception:
    pd = None
    HAS_PANDAS = False

try:
    import openpyxl
    HAS_OPENPYXL = True
except Exception:
    openpyxl = None
    HAS_OPENPYXL = False

try:
    from langchain_huggingface import HuggingFaceEmbeddings
    from langchain_chroma import Chroma
    HAS_CHROMA_HF = True
except Exception:
    HAS_CHROMA_HF = False

from openai import OpenAI
from models import DualRAGResponse, ChunkItem, DocumentMetadata

SYSTEM_PROMPT = """You are a precise Document & Spreadsheet Q&A Assistant. For "document_grounded_answer", answer the user's question using ONLY the provided context and verified tabular computations below.
- If the answer is not explicitly contained in the context, reply: "I cannot find this information in the provided documents."
- Do not make assumptions or bring in outside knowledge into "document_grounded_answer".
- For spreadsheets (.xlsx/.xls/.csv), report exact values and cite the file name, sheet name, and row reference (e.g., "File: report.xlsx, Sheet: Sales, Row 5").

Your response MUST be a valid JSON object matching this schema:
{
  "document_grounded_answer": "...",
  "citations": ["File: <filename>, Sheet: <sheet>, Row X"],
  "supplemental_knowledge_answer": "..."
}

CRITICAL RULES FOR "document_grounded_answer" AND "citations":
1. CONTEXT-ONLY: Answer using ONLY the provided context chunks and verified tabular computations.
2. UNANSWERABLE FALLBACK: If the answer is not explicitly contained in the context, reply EXACTLY:
   "I cannot find this information in the provided documents."
   When this happens, set "citations": [] (empty array).
3. CITATIONS: Cite file name, page/section (for PDFs) or sheet/row reference (for Excel/CSV).

CRITICAL RULES FOR "supplemental_knowledge_answer":
1. Supplemental AI Insight (Beyond Raw File Data): Provide broader context, industry benchmarks, explanations, or trends beyond the uploaded file.
2. Clearly label this section as supplemental AI insight (e.g., "Supplemental AI Insight (beyond raw spreadsheet/document data): ...") rather than raw file facts."""


def _format_cell_val(val: Any) -> str:
    if val is None:
        return ""
    if isinstance(val, float) and val != val:  # NaN
        return ""
    if isinstance(val, (datetime, date)):
        if isinstance(val, datetime) and (val.hour != 0 or val.minute != 0):
            return val.strftime("%Y-%m-%d %H:%M")
        return val.strftime("%Y-%m-%d")
    return str(val).replace("\r\n", " ").replace("\n", " ").strip()


def _parse_spreadsheet(
    file_bytes: bytes, filename: str, ext: str
) -> Tuple[List[ChunkItem], Dict[str, Dict[str, Any]], List[str]]:
    """
    Parses .xlsx, .xls, or .csv into readable row-group ChunkItems plus
    structured tabular sheets (for exact pandas/Python aggregations).
    Handles empty sheets, merged cells, dates, missing values, and large sheets.
    """
    sheets_rows: Dict[str, List[Tuple[int, Dict[str, Any]]]] = {}
    sheet_headers: Dict[str, List[str]] = {}
    sheet_names: List[str] = []

    if ext == "csv":
        text = file_bytes.decode("utf-8-sig", errors="replace")
        reader = csv.reader(io.StringIO(text))
        all_rows = list(reader)
        if all_rows:
            raw_headers = [h.strip() or f"Column_{i+1}" for i, h in enumerate(all_rows[0])]
            headers = _dedupe_headers(raw_headers)
            parsed_rows: List[Tuple[int, Dict[str, Any]]] = []
            for r_idx, row in enumerate(all_rows[1:], start=2):
                if not any(cell.strip() for cell in row):
                    continue
                record = {}
                for c_idx, col in enumerate(headers):
                    raw_val = row[c_idx].strip() if c_idx < len(row) else ""
                    record[col] = _coerce_value(raw_val)
                parsed_rows.append((r_idx, record))
            sheet_names.append("CSV")
            sheet_headers["CSV"] = headers
            sheets_rows["CSV"] = parsed_rows
    elif ext == "xlsx" and HAS_OPENPYXL:
        wb = openpyxl.load_workbook(io.BytesIO(file_bytes), data_only=True)
        for s_name in wb.sheetnames:
            ws = wb[s_name]
            if ws.max_row is None or ws.max_column is None:
                continue
            max_r = min(ws.max_row, 25000)
            max_c = min(ws.max_column, 150)

            # Build grid and propagate merged cell values
            grid = [
                [ws.cell(row=r, column=c).value for c in range(1, max_c + 1)]
                for r in range(1, max_r + 1)
            ]
            # Detect header row (skip single-cell merged banner rows)
            header_idx = 0
            best_score = -1
            for r in range(min(len(grid), 12)):
                non_empty = [v for v in grid[r] if _format_cell_val(v) != ""]
                if not non_empty:
                    continue
                if len(non_empty) == 1 and len(grid) > r + 1:
                    continue
                score = len(non_empty)
                if score > best_score:
                    best_score = score
                    header_idx = r

            for merged in ws.merged_cells.ranges:
                if merged.min_row - 1 >= len(grid) or merged.min_col - 1 >= max_c:
                    continue
                val = grid[merged.min_row - 1][merged.min_col - 1]
                if _format_cell_val(val) == "":
                    continue
                for r in range(merged.min_row - 1, min(merged.max_row, len(grid))):
                    if merged.min_row - 1 < header_idx <= r:
                        continue
                    if r >= header_idx:
                        for c in range(merged.min_col - 1, min(merged.max_col, max_c)):
                            if _format_cell_val(grid[r][c]) == "":
                                grid[r][c] = val

            if not grid:
                continue
            active_cols = [
                c
                for c in range(max_c)
                if any(_format_cell_val(grid[r][c]) != "" for r in range(header_idx, len(grid)))
            ]
            if not active_cols:
                continue

            raw_headers = [
                _format_cell_val(grid[header_idx][c]) or f"Column_{i+1}"
                for i, c in enumerate(active_cols)
            ]
            headers = _dedupe_headers(raw_headers)
            parsed_rows = []
            for r in range(header_idx + 1, len(grid)):
                row_num = r + 1
                record = {}
                has_val = False
                for i, c in enumerate(active_cols):
                    val = grid[r][c]
                    disp = _format_cell_val(val)
                    if disp != "":
                        has_val = True
                        record[headers[i]] = val if isinstance(val, (int, float)) else disp
                    else:
                        record[headers[i]] = None
                if has_val:
                    parsed_rows.append((row_num, record))

            if parsed_rows:
                sheet_names.append(s_name)
                sheet_headers[s_name] = headers
                sheets_rows[s_name] = parsed_rows
    elif HAS_PANDAS:
        excel_data = pd.read_excel(io.BytesIO(file_bytes), sheet_name=None)
        for s_name, df in excel_data.items():
            if df is None or df.empty:
                continue
            df = df.dropna(how="all")
            if df.empty:
                continue
            headers = _dedupe_headers([str(c).strip() or f"Column_{i+1}" for i, c in enumerate(df.columns)])
            df.columns = headers
            parsed_rows = []
            for offset, (_, row) in enumerate(df.iterrows()):
                record = {}
                for col in headers:
                    val = row[col]
                    disp = _format_cell_val(val)
                    record[col] = float(val) if isinstance(val, (int, float)) and val == val else (disp or None)
                parsed_rows.append((offset + 2, record))
            sheet_names.append(str(s_name))
            sheet_headers[str(s_name)] = headers
            sheets_rows[str(s_name)] = parsed_rows
    else:
        raise ValueError("Excel parsing requires openpyxl or pandas installed in backend.")

    chunks: List[ChunkItem] = []
    tabular_store: Dict[str, Dict[str, Any]] = {}

    for s_idx, s_name in enumerate(sheet_names, start=1):
        headers = sheet_headers[s_name]
        rows = sheets_rows[s_name]
        tabular_store[s_name] = {
            "sheet_index": s_idx,
            "headers": headers,
            "rows": rows,
        }

        # Sheet summary chunk
        summary_text = (
            f"Sheet: {s_name} | File: {filename} | Total Rows: {len(rows)}\n"
            f"Columns ({len(headers)}): {', '.join(headers)}"
        )
        chunks.append(
            ChunkItem(
                id=f"xls_s{s_idx}_summary",
                text=summary_text,
                page_number=s_idx,
                section_or_para=f"Sheet: {s_name} (Overview)",
                source_file=filename,
                source_type="excel",
                sheet_name=s_name,
                row_range=f"Rows {rows[0][0]}-{rows[-1][0]}" if rows else "Row 1",
            )
        )

        # Group rows cleanly into ~950-char chunks preserving header context
        buf: List[str] = []
        buf_len = 0
        start_r = rows[0][0] if rows else 2
        end_r = start_r

        def flush_buf():
            nonlocal buf, buf_len, start_r, end_r
            if not buf:
                return
            row_range = f"Row {start_r}" if start_r == end_r else f"Rows {start_r}-{end_r}"
            chunks.append(
                ChunkItem(
                    id=f"xls_s{s_idx}_r{start_r}_{end_r}",
                    text=f"Sheet: {s_name} | Columns: {', '.join(headers)}\n" + "\n".join(buf),
                    page_number=s_idx,
                    section_or_para=f"Sheet: {s_name}, {row_range}",
                    source_file=filename,
                    source_type="excel",
                    sheet_name=s_name,
                    row_range=row_range,
                )
            )
            buf = []
            buf_len = 0

        for row_num, rec in rows:
            parts = [
                f"{col}: {_format_cell_val(rec[col])}"
                for col in headers
                if rec.get(col) is not None and _format_cell_val(rec.get(col)) != ""
            ]
            line = f"Sheet: {s_name} | Row {row_num} | " + " | ".join(parts)
            if buf and (buf_len + len(line) > 950 or len(buf) >= 10):
                flush_buf()
            if not buf:
                start_r = row_num
            buf.append(line)
            buf_len += len(line) + 1
            end_r = row_num
        flush_buf()

    return chunks, tabular_store, sheet_names


def _dedupe_headers(raw_headers: List[str]) -> List[str]:
    counts: Dict[str, int] = {}
    out: List[str] = []
    for idx, h in enumerate(raw_headers):
        base = h.strip() or f"Column_{idx + 1}"
        prev = counts.get(base, 0)
        counts[base] = prev + 1
        out.append(base if prev == 0 else f"{base} ({prev + 1})")
    return out


def _coerce_value(raw: str) -> Any:
    if raw == "":
        return None
    cleaned = raw.replace("$", "").replace(",", "").strip()
    if re.fullmatch(r"-?\d+(\.\d+)?", cleaned):
        try:
            return float(cleaned) if "." in cleaned else int(cleaned)
        except ValueError:
            pass
    return raw


class DocumentRAGPipeline:
    def __init__(self, session_id: str, api_key: Optional[str] = None):
        self.session_id = session_id
        self.api_key = api_key or os.getenv("OPENAI_API_KEY")
        self.chunks: List[ChunkItem] = []
        self.metadata: Optional[DocumentMetadata] = None
        self.vectorstore = None
        self.retriever = None
        self.source_type: str = "pdf"
        self.tabular_store: Dict[str, Dict[str, Any]] = {}

    def parse_document(self, file_bytes: bytes, filename: str) -> Tuple[List[Dict[str, Any]], int, bool]:
        ext = filename.split(".")[-1].lower()
        pages = []
        is_scanned_warning = False

        if ext == "pdf":
            self.source_type = "pdf"
            reader = PdfReader(io.BytesIO(file_bytes))
            total_pages = len(reader.pages)
            total_chars = 0
            for p_idx, page in enumerate(reader.pages):
                text = page.extract_text() or ""
                total_chars += len(text.strip())
                pages.append({"page_number": p_idx + 1, "text": text.strip()})
            if total_chars < 50:
                is_scanned_warning = True

        elif ext == "docx":
            self.source_type = "docx"
            doc = docx.Document(io.BytesIO(file_bytes))
            full_text = "\n\n".join([p.text for p in doc.paragraphs if p.text.strip()])
            paragraphs = full_text.split("\n\n")
            curr_page = 1
            buffer = []
            curr_len = 0
            for para in paragraphs:
                if curr_len + len(para) > 2500 and buffer:
                    pages.append({"page_number": curr_page, "text": "\n\n".join(buffer)})
                    curr_page += 1
                    buffer = [para]
                    curr_len = len(para)
                else:
                    buffer.append(para)
                    curr_len += len(para)
            if buffer:
                pages.append({"page_number": curr_page, "text": "\n\n".join(buffer)})
            total_pages = len(pages) or 1
            if len(full_text.strip()) < 30:
                is_scanned_warning = True

        elif ext == "txt":
            self.source_type = "txt"
            raw_text = file_bytes.decode("utf-8", errors="ignore")
            sections = raw_text.split("\n\n")
            curr_page = 1
            buffer = []
            curr_len = 0
            for sec in sections:
                if curr_len + len(sec) > 2000 and buffer:
                    pages.append({"page_number": curr_page, "text": "\n\n".join(buffer)})
                    curr_page += 1
                    buffer = [sec]
                    curr_len = len(sec)
                else:
                    buffer.append(sec)
                    curr_len += len(sec)
            if buffer:
                pages.append({"page_number": curr_page, "text": "\n\n".join(buffer)})
            total_pages = len(pages) or 1
            if len(raw_text.strip()) < 20:
                is_scanned_warning = True

        else:
            raise ValueError(f"Unsupported format: .{ext}")

        return pages, total_pages, is_scanned_warning

    def chunk_and_index(self, file_bytes: bytes, filename: str) -> DocumentMetadata:
        ext = filename.split(".")[-1].lower()
        sheet_names: Optional[List[str]] = None

        if ext in ("xlsx", "xls", "csv"):
            self.source_type = "excel"
            chunk_items, self.tabular_store, sheet_names = _parse_spreadsheet(
                file_bytes, filename, ext
            )
            total_pages = len(sheet_names) or 1
            is_scanned = len(chunk_items) == 0
        else:
            pages, total_pages, is_scanned = self.parse_document(file_bytes, filename)
            chunk_items = []
            chk_count = 1
            for page in pages:
                page_text = page["text"]
                if not page_text:
                    continue
                paras = [p.strip() for p in page_text.split("\n\n") if p.strip()]
                for p_idx, para in enumerate(paras):
                    step = 650
                    for start in range(0, max(1, len(para)), step):
                        sub_chk = para[start:start + 800].strip()
                        if not sub_chk:
                            continue
                        label = f"Para {p_idx + 1}"
                        chunk_items.append(
                            ChunkItem(
                                id=f"chk_{chk_count}",
                                text=sub_chk,
                                page_number=page["page_number"],
                                section_or_para=label,
                                source_file=filename,
                                source_type=self.source_type,
                            )
                        )
                        chk_count += 1

        if not chunk_items:
            raise ValueError("No extractable text or spreadsheet data found in file.")

        self.chunks = chunk_items

        if HAS_CHROMA_HF:
            try:
                embeddings = HuggingFaceEmbeddings(model_name="BAAI/bge-small-en-v1.5")
                texts = [c.text for c in chunk_items]
                metadatas = [
                    {
                        "source": c.source_file,
                        "source_type": c.source_type or self.source_type,
                        "sheet_name": c.sheet_name or "",
                        "row_range": c.row_range or "",
                        "page": c.page_number - 1,
                        "section": c.section_or_para,
                        "id": c.id,
                    }
                    for c in chunk_items
                ]
                self.vectorstore = Chroma.from_texts(
                    texts=texts,
                    embedding=embeddings,
                    metadatas=metadatas,
                )
                self.retriever = self.vectorstore.as_retriever(search_kwargs={"k": 4})
            except Exception as e:
                print("HuggingFace/Chroma initialization notice:", e)

        self.metadata = DocumentMetadata(
            id=self.session_id,
            name=filename,
            size=len(file_bytes),
            type=ext,
            source_type=self.source_type,
            sheet_names=sheet_names,
            page_count=total_pages,
            chunk_count=len(chunk_items),
            uploaded_at=datetime.utcnow().isoformat(),
            is_scanned_warning=is_scanned,
            status="ready",
        )
        return self.metadata

    def _compute_tabular_context(self, question: str) -> Optional[str]:
        """Safe structured aggregation helper across all parsed rows."""
        if not self.tabular_store:
            return None
        q_lower = question.lower()
        if not re.search(
            r"\b(sum|total|avg|average|mean|count|how many|min|minimum|lowest|max|maximum|highest|overview|sheets|columns)\b",
            q_lower,
        ):
            return None

        blocks: List[str] = []
        for s_name, info in self.tabular_store.items():
            headers = info["headers"]
            rows = info["rows"]
            lines = [f"[Sheet \"{s_name}\" | {len(rows)} rows | Columns: {', '.join(headers)}]"]
            for col in headers:
                nums = [
                    (r_num, rec[col])
                    for r_num, rec in rows
                    if isinstance(rec.get(col), (int, float))
                ]
                if nums:
                    total = sum(v for _, v in nums)
                    avg = total / len(nums)
                    min_r, min_v = min(nums, key=lambda x: x[1])
                    max_r, max_v = max(nums, key=lambda x: x[1])
                    lines.append(
                        f"• {col}: sum={total:.4g}, avg={avg:.4g}, min={min_v} (Row {min_r}), max={max_v} (Row {max_r}), count={len(nums)}"
                    )
            blocks.append("\n".join(lines))
        return "VERIFIED TABULAR COMPUTATIONS:\n" + "\n\n".join(blocks)

    def query(self, question: str, top_k: int = 4) -> Tuple[DualRAGResponse, List[ChunkItem]]:
        if not self.chunks:
            raise ValueError("Document not indexed. Upload a document first.")

        retrieved_chunks: List[ChunkItem] = []

        if self.retriever:
            try:
                docs = self.retriever.invoke(question)
                for d in docs:
                    meta = d.metadata
                    retrieved_chunks.append(
                        ChunkItem(
                            id=meta.get("id", "chk"),
                            text=d.page_content,
                            page_number=meta.get("page", 0) + 1,
                            section_or_para=meta.get("section", "Section"),
                            source_file=meta.get("source", self.metadata.name if self.metadata else ""),
                            source_type=meta.get("source_type", self.source_type),
                            sheet_name=meta.get("sheet_name") or None,
                            row_range=meta.get("row_range") or None,
                        )
                    )
            except Exception as e:
                print("Retriever invoke fallback:", e)

        if not retrieved_chunks:
            q_terms = set(re.findall(r"\w+", question.lower()))
            scored = []
            for c in self.chunks:
                c_terms = set(re.findall(r"\w+", c.text.lower()))
                overlap = len(q_terms.intersection(c_terms))
                scored.append((overlap, c))
            scored.sort(key=lambda x: x[0], reverse=True)
            retrieved_chunks = [item[1] for item in scored[:top_k]]

        tabular_ctx = self._compute_tabular_context(question)
        context_blocks = []
        for idx, chunk in enumerate(retrieved_chunks):
            loc = (
                f"File: {chunk.source_file}, Sheet: {chunk.sheet_name}, {chunk.row_range or chunk.section_or_para}"
                if chunk.source_type == "excel" and chunk.sheet_name
                else f"Document: {chunk.source_file}, Page {chunk.page_number}, {chunk.section_or_para}"
            )
            context_blocks.append(f"--- CONTEXT CHUNK {idx + 1} [{loc}] ---\n{chunk.text}\n")

        context_str = "\n".join(context_blocks)
        if tabular_ctx:
            context_str = f"{tabular_ctx}\n\n{context_str}"

        user_prompt = f"""Context:
{context_str}

Question:
{question}

Instructions:
Answer using ONLY the provided context above for "document_grounded_answer" (or reply "I cannot find this information in the provided documents.").
Cite exact sheet/row references for spreadsheets or page/section references for documents.
Provide extra AI insight in "supplemental_knowledge_answer", clearly labeled as supplemental AI insight rather than raw spreadsheet/document data."""

        if self.api_key and not self.api_key.startswith("sk-dummy"):
            client = OpenAI(api_key=self.api_key)
            completion = client.chat.completions.create(
                model="gpt-4o",
                messages=[
                    {"role": "system", "content": SYSTEM_PROMPT},
                    {"role": "user", "content": user_prompt},
                ],
                response_format={"type": "json_object"},
                temperature=0.1,
            )
            data = json.loads(completion.choices[0].message.content)
            return (
                DualRAGResponse(
                    document_grounded_answer=data.get(
                        "document_grounded_answer",
                        "I cannot find this information in the provided documents.",
                    ),
                    citations=data.get("citations", []),
                    supplemental_knowledge_answer=data.get(
                        "supplemental_knowledge_answer", ""
                    ),
                ),
                retrieved_chunks,
            )

        doc_name = self.metadata.name if self.metadata else "Document"
        if tabular_ctx:
            return (
                DualRAGResponse(
                    document_grounded_answer=f"Exact calculations from {doc_name}:\n\n{tabular_ctx}",
                    citations=[f"File: {doc_name}, Sheet: {s}" for s in self.tabular_store.keys()],
                    supplemental_knowledge_answer=(
                        f"Supplemental AI Insight (beyond raw spreadsheet data): When reviewing '{question}', "
                        "analysts typically benchmark these totals against historical periods and check variance drivers."
                    ),
                ),
                retrieved_chunks,
            )

        top_chunk = retrieved_chunks[0] if retrieved_chunks else None
        if top_chunk and any(
            w in top_chunk.text.lower()
            for w in re.findall(r"\w+", question.lower())
            if len(w) > 3
        ):
            cite = (
                f"File: {doc_name}, Sheet: {top_chunk.sheet_name}, {top_chunk.row_range or top_chunk.section_or_para}"
                if top_chunk.source_type == "excel" and top_chunk.sheet_name
                else f"Document: {doc_name}, Page {top_chunk.page_number}"
            )
            return (
                DualRAGResponse(
                    document_grounded_answer=f"From {cite}:\n\n\"{top_chunk.text}\"",
                    citations=[cite],
                    supplemental_knowledge_answer=(
                        f"Supplemental AI Insight (beyond the provided file): Context regarding '{question}' "
                        "typically benefits from cross-checking definitions, trends, and operational benchmarks."
                    ),
                ),
                retrieved_chunks,
            )

        return (
            DualRAGResponse(
                document_grounded_answer="I cannot find this information in the provided documents.",
                citations=[],
                supplemental_knowledge_answer=(
                    f"Supplemental AI Insight (beyond the provided file): While '{doc_name}' does not mention "
                    f"'{question}', industry knowledge indicates this relates to broader domain standards."
                ),
            ),
            retrieved_chunks,
        )
