import os
import glob
from langchain_community.document_loaders import DirectoryLoader, PyPDFLoader, TextLoader
from langchain_core.documents import Document
from langchain_text_splitters import RecursiveCharacterTextSplitter
from langchain_huggingface import HuggingFaceEmbeddings
from langchain_chroma import Chroma
from rag_pipeline import DocumentRAGPipeline, _parse_spreadsheet

DOCS_DIR = os.path.join(os.path.dirname(__file__), "docs")
DB_DIR = os.path.join(os.path.dirname(__file__), "chroma_db")

def train_knowledge_base():
    if not os.path.exists(DOCS_DIR):
        os.makedirs(DOCS_DIR)
        print(f"Created {DOCS_DIR}/ folder. Place your PDF, Excel (.xlsx/.xls/.csv), or TXT files inside and run again.")
        return

    # 1. Load all PDF and TXT documents from the folder
    pdf_loader = DirectoryLoader(DOCS_DIR, glob="**/*.pdf", loader_cls=PyPDFLoader)
    txt_loader = DirectoryLoader(DOCS_DIR, glob="**/*.txt", loader_cls=TextLoader)

    text_docs = pdf_loader.load() + txt_loader.load()
    for d in text_docs:
        d.metadata["source_type"] = "pdf" if str(d.metadata.get("source", "")).lower().endswith(".pdf") else "txt"

    # 2. Split text documents into overlapping chunks
    splitter = RecursiveCharacterTextSplitter(
        chunk_size=800,
        chunk_overlap=150
    )
    chunks = splitter.split_documents(text_docs) if text_docs else []

    # 3. Load and parse DOC / DOCX / Excel / CSV files into structured documents
    word_files = (
        glob.glob(os.path.join(DOCS_DIR, "**", "*.docx"), recursive=True)
        + glob.glob(os.path.join(DOCS_DIR, "**", "*.doc"), recursive=True)
    )
    for filepath in word_files:
        filename = os.path.basename(filepath)
        with open(filepath, "rb") as f:
            file_bytes = f.read()
        helper = DocumentRAGPipeline(session_id=filename)
        pages, _, _ = helper.parse_document(file_bytes, filename)
        for p in pages:
            if p.get("text"):
                for sub_idx, piece in enumerate(splitter.split_text(p["text"])):
                    chunks.append(
                        Document(
                            page_content=piece,
                            metadata={
                                "source": filename,
                                "source_type": helper.source_type,
                                "file_type": filename.split(".")[-1].lower(),
                                "page": p["page_number"] - 1,
                                "page_or_sheet": str(p["page_number"]),
                            },
                        )
                    )

    excel_files = (
        glob.glob(os.path.join(DOCS_DIR, "**", "*.xlsx"), recursive=True)
        + glob.glob(os.path.join(DOCS_DIR, "**", "*.xls"), recursive=True)
        + glob.glob(os.path.join(DOCS_DIR, "**", "*.csv"), recursive=True)
    )
    for filepath in excel_files:
        ext = filepath.split(".")[-1].lower()
        filename = os.path.basename(filepath)
        with open(filepath, "rb") as f:
            file_bytes = f.read()
        excel_chunks, _, _ = _parse_spreadsheet(file_bytes, filename, ext)
        for chk in excel_chunks:
            chunks.append(
                Document(
                    page_content=chk.text,
                    metadata={
                        "source": chk.source_file,
                        "source_type": "excel",
                        "file_type": ext,
                        "sheet_name": chk.sheet_name or "",
                        "page_or_sheet": str(chk.sheet_name or chk.page_number),
                        "row_range": chk.row_range or "",
                        "page": chk.page_number - 1,
                        "section": chk.section_or_para,
                        "id": chk.id,
                    },
                )
            )

    if not chunks:
        print(f"No PDF, DOC/DOCX, TXT, or Excel/CSV files found in {DOCS_DIR}/")
        return

    for idx, d in enumerate(chunks):
        src = os.path.basename(str(d.metadata.get("source", "Document")))
        d.metadata["source_file"] = src
        d.metadata.setdefault("file_type", src.split(".")[-1].lower() if "." in src else "txt")
        d.metadata.setdefault("page_or_sheet", str(int(d.metadata.get("page", 0)) + 1))
        d.metadata["chunk_index"] = idx

    print(f"Prepared {len(chunks)} searchable chunks across documents & spreadsheets.")

    # 4. Create embeddings and save permanently to ChromaDB
    print("Generating HuggingFace embeddings (BAAI/bge-small-en-v1.5)...")
    embeddings = HuggingFaceEmbeddings(model_name="BAAI/bge-small-en-v1.5")
    Chroma.from_documents(
        documents=chunks,
        embedding=embeddings,
        persist_directory=DB_DIR
    )
    print(f"Training complete! Knowledge base saved to {DB_DIR}/")

if __name__ == "__main__":
    train_knowledge_base()
