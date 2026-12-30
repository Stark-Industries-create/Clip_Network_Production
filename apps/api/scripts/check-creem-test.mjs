// Read-only. The only provider request is GET /products/search. Never print key, IDs or provider errors.
import { verifyCreemTestCatalog, CreemApiError, creemEnvironment } from '../dist/integrations/creem.js';

if (creemEnvironment() !== 'test') {
  console.error('Missing valid creem_test_ key. No request made.');
  process.exitCode = 2;
} else {
  try {
    const products = await verifyCreemTestCatalog();
    console.table(products);
    if (products.some(item => item.status !== 'verified')) process.exitCode = 1;
  } catch (error) {
    console.error('Test catalog request failed', error instanceof CreemApiError ? error.status : 'connection or response error');
    process.exitCode = 1;
  }
}
