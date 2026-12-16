const createJiti = require('jiti');
const jiti = createJiti(__filename);

async function main() {
  const mod = jiti('./excel-rag.test.ts');
  await mod.runAllTests();
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
