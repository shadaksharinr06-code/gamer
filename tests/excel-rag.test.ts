import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { parseDocument } from '../lib/document-parser';
import { RecursiveTextSplitter } from '../lib/text-splitter';
import { vectorStore } from '../lib/vector-store';
import { executeDualRagQuery } from '../lib/query-engine';
import { buildUserPrompt } from '../lib/prompt-templates';

function buildMultiSheetXlsxBuffer(): Buffer {
  const wb = XLSX.utils.book_new();

  // Sheet 1: Sales with merged title banner, merged Region group, dates, and missing values
  const salesRows: any[][] = [
    ['FY 2025 Regional Sales Report', null, null, null, null, null], // Row 1: merged banner
    ['Region', 'Category', 'Product', 'LaunchDate', 'Revenue', 'Notes'], // Row 2: header
    ['North', 'Electronics', 'Laptop Pro', new Date('2025-03-15T00:00:00Z'), 1200, 'Flagship'], // Row 3
    [null, 'Electronics', 'Tablet Mini', new Date('2025-04-10T00:00:00Z'), 800, null], // Row 4: merged Region=North, missing Notes
    ['South', 'Furniture', 'Ergo Chair', new Date('2025-01-20T00:00:00Z'), 450, 'Bestseller'], // Row 5
    ['South', 'Electronics', 'Smart Monitor', new Date('2025-02-05T00:00:00Z'), 550, ''], // Row 6
  ];
  const wsSales = XLSX.utils.aoa_to_sheet(salesRows);
  wsSales['!merges'] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: 5 } }, // Merged banner A1:F1
    { s: { r: 2, c: 0 }, e: { r: 3, c: 0 } }, // Merged Region "North" A3:A4
  ];
  XLSX.utils.book_append_sheet(wb, wsSales, 'Sales');

  // Sheet 2: Empty sheet (must be handled gracefully)
  const wsEmpty = XLSX.utils.aoa_to_sheet([]);
  XLSX.utils.book_append_sheet(wb, wsEmpty, 'EmptyNotes');

  // Sheet 3: LargeInventory (150 rows)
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
  console.log('1. Testing multi-sheet .xlsx parsing (merged cells, dates, empty & large sheets)...');
  const xlsxBuf = buildMultiSheetXlsxBuffer();
  const parsedXlsx = await parseDocument(
    xlsxBuf,
    'company_report.xlsx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );

  assert.equal(parsedXlsx.sourceType, 'excel');
  assert.deepEqual(parsedXlsx.sheetNames, ['Sales', 'LargeInventory']);
  assert.ok(parsedXlsx.emptySheetNames?.includes('EmptyNotes'));
  assert.equal(parsedXlsx.isScannedWarning, false);

  const splitter = new RecursiveTextSplitter({ chunkSize: 1000, chunkOverlap: 150 });
  const xlsxChunks = splitter.createChunksFromParsedResult(parsedXlsx, 'company_report.xlsx');
  assert.ok(xlsxChunks.length > 3, 'Expected multiple chunks across multi-sheet workbook');
  assert.ok(
    xlsxChunks.every((c) => c.sourceType === 'excel'),
    'All Excel chunks must carry sourceType="excel"'
  );

  // Verify merged cell propagation (Row 4 Tablet Mini must carry Region: North) and ISO date formatting
  const salesRowChunk = xlsxChunks.find(
    (c) => c.sheetName === 'Sales' && c.text.includes('Tablet Mini')
  );
  assert.ok(salesRowChunk, 'Should find Sales chunk containing Tablet Mini');
  assert.ok(
    salesRowChunk!.text.includes('Row 4') && salesRowChunk!.text.includes('Region: North'),
    'Merged Region="North" should be propagated onto Row 4'
  );
  assert.ok(
    salesRowChunk!.text.includes('LaunchDate: 2025-04-10'),
    'Date should be formatted cleanly as YYYY-MM-DD'
  );
  assert.ok(
    !salesRowChunk!.text.includes('Row 4 | Region: North | Category: Electronics | Product: Tablet Mini | LaunchDate: 2025-04-10 | Revenue: 800 | Notes:'),
    'Missing Notes cell should not render dangling empty column'
  );

  console.log('2. Testing .xls and .csv ingestion...');
  const xlsBuf = buildXlsBuffer();
  const parsedXls = await parseDocument(xlsBuf, 'legacy.xls', 'application/vnd.ms-excel');
  assert.equal(parsedXls.sourceType, 'excel');
  assert.deepEqual(parsedXls.sheetNames, ['Budget']);
  assert.equal(parsedXls.tabularSheets?.[0].rows.length, 2);

  const csvBuf = Buffer.from('Item,Price,Qty\nNotebook,"$12.50",4\nPen,$2.50,10\n', 'utf-8');
  const parsedCsv = await parseDocument(csvBuf, 'supplies.csv', 'text/plain');
  assert.equal(parsedCsv.sourceType, 'excel');
  assert.equal(parsedCsv.tabularSheets?.[0].totalRows, 2);
  assert.equal(parsedCsv.tabularSheets?.[0].rows[0].values['Price'], 12.5);

  console.log('3. Testing vector store storage & retrieval for Excel + TXT alongside...');
  const xlsxSessionId = 'test_xlsx_session';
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

  const txtSessionId = 'test_txt_session';
  const parsedTxt = await parseDocument(
    Buffer.from('Project Apollo targets 99.9% uptime across regional clusters.', 'utf-8'),
    'notes.txt',
    'text/plain'
  );
  const txtChunks = splitter.createChunksFromParsedResult(parsedTxt, 'notes.txt');
  await vectorStore.storeDocumentChunks(txtSessionId, txtChunks, {
    filename: 'notes.txt',
    pageCount: 1,
    chunkCount: txtChunks.length,
    sourceType: 'txt',
  });
  const txtHits = await vectorStore.similaritySearch(txtSessionId, 'uptime', 2);
  assert.equal(txtHits[0].sourceType, 'txt');

  console.log('4. Testing grounded Q&A, exact tabular aggregations, citations & supplemental insights...');
  // Total Revenue across Sales: 1200 + 800 + 450 + 550 = 3000
  const totalRes = await executeDualRagQuery({
    query: 'What is the total revenue in Sales?',
    sessionId: xlsxSessionId,
  });
  assert.ok(
    totalRes.response.document_grounded_answer.includes('3,000') ||
      totalRes.response.document_grounded_answer.includes('3000'),
    `Expected total revenue 3,000 in answer, got: ${totalRes.response.document_grounded_answer}`
  );
  assert.ok(
    totalRes.response.citations.some((c) => c.includes('Sales')),
    'Citations must include Sheet Sales'
  );
  assert.ok(
    totalRes.response.supplemental_knowledge_answer.includes('Supplemental AI Insight'),
    'Supplemental answer must be explicitly labeled as Supplemental AI Insight'
  );

  // Filtered total for merged Region="North": 1200 + 800 = 2000
  const northRes = await executeDualRagQuery({
    query: 'What is the total revenue for North?',
    sessionId: xlsxSessionId,
  });
  assert.ok(
    northRes.response.document_grounded_answer.includes('2,000') ||
      northRes.response.document_grounded_answer.includes('2000'),
    `Expected North filtered sum 2,000 (including merged row 4), got: ${northRes.response.document_grounded_answer}`
  );

  // Group-by Category: Electronics = 2550 (avg 850), Furniture = 450
  const groupRes = await executeDualRagQuery({
    query: 'What is the total revenue by Category in Sales?',
    sessionId: xlsxSessionId,
  });
  assert.ok(
    groupRes.response.document_grounded_answer.includes('2,550') &&
      groupRes.response.document_grounded_answer.includes('450'),
    `Expected group totals 2,550 and 450, got: ${groupRes.response.document_grounded_answer}`
  );

  // Max Stock in 150-row LargeInventory sheet: row 143 (i=142 -> row 143) has Stock = 9999
  const maxRes = await executeDualRagQuery({
    query: 'What is the highest Stock in LargeInventory?',
    sessionId: xlsxSessionId,
  });
  assert.ok(
    maxRes.response.document_grounded_answer.includes('9,999') &&
      maxRes.response.document_grounded_answer.includes('Row 143'),
    `Expected max Stock 9,999 at Row 143, got: ${maxRes.response.document_grounded_answer}`
  );

  // Unanswerable question fallback + labeled supplemental insight
  const missingRes = await executeDualRagQuery({
    query: 'What is the orbital velocity of Mars colonization spacecraft?',
    sessionId: xlsxSessionId,
  });
  assert.equal(
    missingRes.response.document_grounded_answer,
    'I cannot find this information in the provided documents.'
  );
  assert.deepEqual(missingRes.response.citations, []);
  assert.ok(
    missingRes.response.supplemental_knowledge_answer.includes('Supplemental AI Insight')
  );

  console.log('5. Testing LLM prompt separation with Sheet/Row context...');
  const prompt = buildUserPrompt(
    'What is the total revenue?',
    totalRes.retrievedChunks,
    'VERIFIED TABULAR COMPUTATIONS: Sum = 3,000'
  );
  assert.ok(prompt.includes('VERIFIED TABULAR COMPUTATIONS'));
  assert.ok(prompt.includes('Sheet: Sales'));
  assert.ok(prompt.includes('supplemental_knowledge_answer'));

  vectorStore.clearSession(xlsxSessionId);
  vectorStore.clearSession(txtSessionId);
  console.log('ALL EXCEL & RAG INTEGRATION TESTS PASSED!');
}
