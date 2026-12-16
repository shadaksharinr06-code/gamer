const createJiti = require('jiti');
const jiti = createJiti(__filename);

async function main() {
  const ragMod = jiti('./excel-rag.test.ts');
  await ragMod.runAllTests();

  const authMod = jiti('./auth.test.ts');
  await authMod.runAuthTests();
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
