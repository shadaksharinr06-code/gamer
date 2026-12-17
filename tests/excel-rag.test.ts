import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import JSZip from 'jszip';
import { parseDocument } from '../lib/document-parser';
import { RecursiveTextSplitter } from '../lib/text-splitter';
import { vectorStore } from '../lib/vector-store';
import { executeDualRagQuery } from '../lib/query-engine';
import { buildUserPrompt, SYSTEM_PROMPT } from '../lib/prompt-templates';

function buildMinimalPdfBuffer(textLine: string): Buffer {
  const escaped = textLine.replace(/([()\\])/g, '\\$1');
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const objs: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  let pdf = '%PDF-1.4\n%Test\n';
  const offsets: number[] = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

async function buildSampleDocxBuffer(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
    </Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p><w:r><w:t>1. Disaster Recovery Overview</w:t></w:r></w:p>
        <w:p><w:r><w:t>All Tier-1 databases use multi-region replication and encrypted snapshots.</w:t></w:r></w:p>
        <w:p><w:r><w:t>2. Data Retention Policy</w:t></w:r></w:p>
        <w:p><w:r><w:t>All customer records are encrypted at rest using AES-256. Audit logs remain archived for 7 years before automated purging.</w:t></w:r></w:p>
        <w:p><w:r><w:t>Exceptions require written CISO approval.</w:t></w:r></w:p>
        <w:tbl>
          <w:tr>
            <w:tc><w:p><w:r><w:t>Metric</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>Target</w:t></w:r></w:p></w:tc>
          </w:tr>
          <w:tr>
            <w:tc><w:p><w:r><w:t>RTO</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>15 minutes</w:t></w:r></w:p></w:tc>
          </w:tr>
          <w:tr>
            <w:tc><w:p><w:r><w:t>RPO</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>5 minutes</w:t></w:r></w:p></w:tc>
          </w:tr>
        </w:tbl>
      </w:body>
    </w:document>`
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

function buildMultiSheetXlsxBuffer(): Buffer {
  const wb = XLSX.utils.book_new();

  const salesRows: any[][] = [
    ['FY 2025 Regional Sales Report', null, null, null, null, null],
    ['Region', 'Category', 'Product', 'LaunchDate', 'Revenue', 'Notes'],
    ['North', 'Electronics', 'Laptop Pro', new Date('2025-03-15T00:00:00Z'), 1200, 'Flagship'],
    [null, 'Electronics', 'Tablet Mini', new Date('2025-04-10T00:00:00Z'), 800, null],
    ['South', 'Furniture', 'Ergo Chair', new Date('2025-01-20T00:00:00Z'), 450, 'Bestseller'],
    ['South', 'Electronics', 'Smart Monitor', new Date('2025-02-05T00:00:00Z'), 550, ''],
  ];
  const wsSales = XLSX.utils.aoa_to_sheet(salesRows);
  wsSales['!merges'] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: 5 } },
    { s: { r: 2, c: 0 }, e: { r: 3, c: 0 } },
  ];
  XLSX.utils.book_append_sheet(wb, wsSales, 'Sales');

  const wsEmpty = XLSX.utils.aoa_to_sheet([]);
  XLSX.utils.book_append_sheet(wb, wsEmpty, 'EmptyNotes');

  const invRows: any[][] = [['SKU', 'ItemName', 'Warehouse', 'Stock']];
  for (let i = 1; i <= 150; i++) {
    invRows.push([
      `SKU-${String(i).padStart(3, '0')}`,
      `Component ${i}`,
      i % 2 === 0 ? 'East' : 'West',
      i === 142 ? 9999 : i * 10,
    ]);
  }
  const wsInv = XLSX.utils.aoa_to_sheet(invRows);
  XLSX.utils.book_append_sheet(wb, wsInv, 'LargeInventory');

  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

function buildXlsBuffer(): Buffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['Department', 'Headcount', 'Budget'],
    ['Engineering', 24, 320000],
    ['Design', 8, 95000],
  ]);
  XLSX.utils.book_append_sheet(wb, ws, 'Budget');
  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xls' }));
}

export async function runAllTests() {
  const splitter = new RecursiveTextSplitter({ chunkSize: 1000, chunkOverlap: 150 });

  console.log('1. Testing multi-sheet .xlsx, .xls, and .csv parsing + consistent metadata...');
  const xlsxBuf = buildMultiSheetXlsxBuffer();
  const parsedXlsx = await parseDocument(
    xlsxBuf,
    'company_report.xlsx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  assert.equal(parsedXlsx.sourceType, 'excel');
  assert.deepEqual(parsedXlsx.sheetNames, ['Sales', 'LargeInventory']);
  assert.ok(parsedXlsx.emptySheetNames?.includes('EmptyNotes'));

  const xlsxChunks = splitter.createChunksFromParsedResult(parsedXlsx, 'company_report.xlsx');
  assert.ok(xlsxChunks.length > 3);
  assert.equal(xlsxChunks[0].metadata?.source_file, 'company_report.xlsx');
  assert.equal(xlsxChunks[0].metadata?.file_type, 'xlsx');
  assert.equal(xlsxChunks[0].metadata?.page_or_sheet, 'Sales');
  assert.equal(xlsxChunks[0].metadata?.chunk_index, 0);

  const salesRowChunk = xlsxChunks.find(
    (c) => c.sheetName === 'Sales' && c.text.includes('Tablet Mini')
  );
  assert.ok(salesRowChunk);
  assert.ok(
    salesRowChunk!.text.includes('Row 4') && salesRowChunk!.text.includes('Region: North'),
    'Merged Region="North" should be propagated onto Row 4'
  );
  assert.ok(salesRowChunk!.text.includes('LaunchDate: 2025-04-10'));

  const parsedXls = await parseDocument(buildXlsBuffer(), 'legacy.xls', 'application/vnd.ms-excel');
  assert.equal(parsedXls.sourceType, 'excel');
  assert.equal(parsedXls.fileType, 'xls');

  const parsedCsv = await parseDocument(
    Buffer.from('Item,Price,Qty\nNotebook,"$12.50",4\nPen,$2.50,10\n', 'utf-8'),
    'supplies.csv',
    'text/plain'
  );
  assert.equal(parsedCsv.sourceType, 'excel');
  assert.equal(parsedCsv.tabularSheets?.[0].rows[0].values['Price'], 12.5);

  console.log('2. Testing .pdf, .docx (paragraphs + tables), .doc, and .txt ingestion...');
  const pdfBuf = buildMinimalPdfBuffer(
    'Platform SLA target is 99.95% uptime with P99 API latency below 150ms.'
  );
  const parsedPdf = await parseDocument(pdfBuf, 'sla_spec.pdf', 'application/pdf');
  assert.equal(parsedPdf.sourceType, 'pdf');
  assert.equal(parsedPdf.fileType, 'pdf');
  const pdfChunks = splitter.createChunksFromParsedResult(parsedPdf, 'sla_spec.pdf');
  assert.ok(pdfChunks.length >= 1);
  assert.ok(pdfChunks[0].text.includes('99.95% uptime'));
  assert.equal(pdfChunks[0].metadata?.source_file, 'sla_spec.pdf');
  assert.equal(pdfChunks[0].metadata?.file_type, 'pdf');
  assert.equal(pdfChunks[0].metadata?.page_or_sheet, 1);

  const docxBuf = await buildSampleDocxBuffer();
  const parsedDocx = await parseDocument(
    docxBuf,
    'dr_policy.docx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  );
  assert.equal(parsedDocx.sourceType, 'docx');
  const docxChunks = splitter.createChunksFromParsedResult(parsedDocx, 'dr_policy.docx');
  const combinedDocx = docxChunks.map((c) => c.text).join('\n');
  assert.ok(combinedDocx.includes('multi-region replication'), 'DOCX paragraph should be extracted');
  assert.ok(
    combinedDocx.includes('Metric: RTO') && combinedDocx.includes('Target: 15 minutes'),
    'DOCX table rows should be extracted cleanly'
  );
  assert.equal(docxChunks[0].metadata?.file_type, 'docx');

  const rtfDocBuf = Buffer.from(
    '{\\rtf1\\ansi Security Audit Notice: Quarterly penetration tests are mandatory.\\par}',
    'utf-8'
  );
  const parsedDoc = await parseDocument(rtfDocBuf, 'audit.doc', 'application/msword');
  assert.equal(parsedDoc.sourceType, 'doc');
  const docChunks = splitter.createChunksFromParsedResult(parsedDoc, 'audit.doc');
  assert.ok(docChunks[0].text.includes('Quarterly penetration tests'));
  assert.equal(docChunks[0].metadata?.file_type, 'doc');

  console.log('3. Testing conditional responses on PDF, DOCX, and Excel (in-file + out-of-file)...');
  const xlsxSessionId = 'test_xlsx_session';
  const pdfSessionId = 'test_pdf_session';
  const docxSessionId = 'test_docx_session';

  await vectorStore.storeDocumentChunks(
    xlsxSessionId,
    xlsxChunks,
    {
      filename: 'company_report.xlsx',
      pageCount: parsedXlsx.pageCount,
      chunkCount: xlsxChunks.length,
      sourceType: 'excel',
      sheetNames: parsedXlsx.sheetNames,
    },
    { tabularSheets: parsedXlsx.tabularSheets }
  );
  await vectorStore.storeDocumentChunks(pdfSessionId, pdfChunks, {
    filename: 'sla_spec.pdf',
    pageCount: parsedPdf.pageCount,
    chunkCount: pdfChunks.length,
    sourceType: 'pdf',
  });
  await vectorStore.storeDocumentChunks(docxSessionId, docxChunks, {
    filename: 'dr_policy.docx',
    pageCount: parsedDocx.pageCount,
    chunkCount: docxChunks.length,
    sourceType: 'docx',
  });

  function assertNoRetrievalJargon(text: string, label: string) {
    assert.ok(
      !/\b(rag|vector|embedding|embeddings|chunk|chunks|similarity|retrieval|bm25|indexer)\b/i.test(text),
      `${label} must NEVER mention RAG/vector/embedding/chunk/similarity/retrieval jargon, got: ${text}`
    );
  }

  // PDF in-file query
  const pdfInFile = await executeDualRagQuery({
    query: 'What is the SLA uptime target?',
    sessionId: pdfSessionId,
  });
  assert.equal(pdfInFile.response.found_in_file, true);
  assert.ok(pdfInFile.response.document_grounded_answer.startsWith('From Your File(s):'));
  assert.ok(pdfInFile.response.document_grounded_answer.includes('99.95%'));
  assert.ok(pdfInFile.response.citations.length > 0);
  assert.ok(
    pdfInFile.response.supplemental_knowledge_answer.startsWith('About This Topic (AI Context):')
  );
  assertNoRetrievalJargon(pdfInFile.response.supplemental_knowledge_answer, 'PDF in-file');

  // PDF out-of-file query
  const pdfOutFile = await executeDualRagQuery({
    query: 'Who won the 1969 Moon landing race?',
    sessionId: pdfSessionId,
  });
  assert.equal(pdfOutFile.response.found_in_file, false);
  assert.equal(
    pdfOutFile.response.document_grounded_answer,
    'The uploaded file(s) do not contain information on this topic.'
  );
  assert.deepEqual(pdfOutFile.response.citations, []);
  assert.ok(
    pdfOutFile.response.supplemental_knowledge_answer.startsWith('About This Topic (AI Information):')
  );
  assertNoRetrievalJargon(pdfOutFile.response.supplemental_knowledge_answer, 'PDF out-of-file');

  // DOCX in-file table query
  const docxInFile = await executeDualRagQuery({
    query: 'What is the RTO target?',
    sessionId: docxSessionId,
  });
  assert.equal(docxInFile.response.found_in_file, true);
  assert.ok(docxInFile.response.document_grounded_answer.includes('15 minutes'));
  assert.ok(
    docxInFile.response.supplemental_knowledge_answer.startsWith('About This Topic (AI Context):')
  );
  assertNoRetrievalJargon(docxInFile.response.supplemental_knowledge_answer, 'DOCX in-file');

  // DOCX heading + multi-sentence paragraph query (must return FULL body facts, NOT just heading/label!)
  const docxRetention = await executeDualRagQuery({
    query: 'What is the Data Retention Policy?',
    sessionId: docxSessionId,
  });
  assert.equal(docxRetention.response.found_in_file, true);
  assert.ok(
    docxRetention.response.document_grounded_answer.includes('AES-256') &&
      docxRetention.response.document_grounded_answer.includes('7 years') &&
      docxRetention.response.document_grounded_answer.includes('automated purging'),
    `Expected full paragraph facts (AES-256, 7 years, automated purging), got: ${docxRetention.response.document_grounded_answer}`
  );
  assert.ok(
    docxRetention.retrievedChunks.some((c) => c.sectionHeading === '2. Data Retention Policy'),
    'Retrieved chunks must preserve sectionHeading metadata'
  );
  assert.ok(
    docxRetention.retrievedChunks.some((c) => c.text.includes('CISO approval')),
    'Nearby neighbor paragraph in same section should be retrieved'
  );

  // Excel in-file aggregation queries (total, filtered merged row, group-by, large sheet max)
  const excelTotal = await executeDualRagQuery({
    query: 'What is the total revenue in Sales?',
    sessionId: xlsxSessionId,
  });
  assert.equal(excelTotal.response.found_in_file, true);
  assert.ok(excelTotal.response.document_grounded_answer.startsWith('From Your File(s):'));
  assert.ok(excelTotal.response.document_grounded_answer.includes('3,000'));
  assert.ok(
    excelTotal.response.supplemental_knowledge_answer.startsWith('About This Topic (AI Context):')
  );
  assertNoRetrievalJargon(excelTotal.response.supplemental_knowledge_answer, 'Excel total');

  const northRes = await executeDualRagQuery({
    query: 'What is the total revenue for North?',
    sessionId: xlsxSessionId,
  });
  assert.ok(northRes.response.document_grounded_answer.includes('2,000'));
  assertNoRetrievalJargon(northRes.response.supplemental_knowledge_answer, 'Excel North');

  const groupRes = await executeDualRagQuery({
    query: 'What is the total revenue by Category in Sales?',
    sessionId: xlsxSessionId,
  });
  assert.ok(
    groupRes.response.document_grounded_answer.includes('2,550') &&
      groupRes.response.document_grounded_answer.includes('450')
  );
  assertNoRetrievalJargon(groupRes.response.supplemental_knowledge_answer, 'Excel groupBy');

  const maxRes = await executeDualRagQuery({
    query: 'What is the highest Stock in LargeInventory?',
    sessionId: xlsxSessionId,
  });
  assert.ok(
    maxRes.response.document_grounded_answer.includes('9,999') &&
      maxRes.response.document_grounded_answer.includes('Row 143')
  );
  assertNoRetrievalJargon(maxRes.response.supplemental_knowledge_answer, 'Excel max');

  // Excel out-of-file query
  const excelOutFile = await executeDualRagQuery({
    query: 'What is the orbital velocity of Mars colonization spacecraft?',
    sessionId: xlsxSessionId,
  });
  assert.equal(excelOutFile.response.found_in_file, false);
  assert.equal(
    excelOutFile.response.document_grounded_answer,
    'The uploaded file(s) do not contain information on this topic.'
  );
  assert.deepEqual(excelOutFile.response.citations, []);
  assert.ok(
    excelOutFile.response.supplemental_knowledge_answer.startsWith('About This Topic (AI Information):')
  );
  assertNoRetrievalJargon(excelOutFile.response.supplemental_knowledge_answer, 'Excel out-of-file');

  console.log('4. Testing conditional system prompt & empty-context prompt passing...');
  assert.ok(SYSTEM_PROMPT.includes('From Your File(s):'));
  assert.ok(SYSTEM_PROMPT.includes('About This Topic (AI Context):'));
  assert.ok(SYSTEM_PROMPT.includes('About This Topic (AI Information):'));
  assert.ok(SYSTEM_PROMPT.includes('NEVER mention RAG'));
  const emptyPrompt = buildUserPrompt('What is photosynthesis?', []);
  assert.ok(emptyPrompt.includes('NO MATCHING FILE EXCERPTS AVAILABLE'));
  assert.ok(emptyPrompt.includes('About This Topic (AI Information):'));

  vectorStore.clearSession(xlsxSessionId);
  vectorStore.clearSession(pdfSessionId);
  vectorStore.clearSession(docxSessionId);
  console.log('ALL MULTI-FORMAT RAG TESTS (PDF, DOCX, DOC, XLSX, XLS, CSV) PASSED!');
}
