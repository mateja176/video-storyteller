const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { app } = require('../lib/index.js');

function request(method, requestPath) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const req = http.request({ port, path: requestPath, method }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          server.close(() => {
            resolve({
              status: res.statusCode,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        });
      });
      req.on('error', (error) => {
        server.close(() => reject(error));
      });
      req.end();
    });
  });
}

test('legacy /token is 410 and does not mint or log credentials', async () => {
  const source = fs.readFileSync(
    path.join(__dirname, '../src/index.ts'),
    'utf8',
  );
  const manifest = fs.readFileSync(
    path.join(__dirname, '../package.json'),
    'utf8',
  );
  assert.equal(source.includes('request'), false);
  assert.equal(source.includes('client_secret'), false);
  assert.equal(source.includes('ICONFINDER'), false);
  assert.equal(manifest.includes('"request"'), false);
  assert.equal(manifest.includes('"dotenv"'), false);

  for (const method of ['GET', 'POST']) {
    const response = await request(method, '/token');
    assert.equal(response.status, 410);
    const body = JSON.parse(response.body);
    assert.equal(body.error, 'gone');
    assert.equal(body.message.includes('iconfinderSearch'), true);
    assert.equal(response.body.includes('client_secret'), false);
    assert.equal(response.body.includes('access_token'), false);
  }
});
