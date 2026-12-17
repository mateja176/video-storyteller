import cors from 'cors';
import express from 'express';

const allowedOrigins = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'https://video-storyteller-dev.web.app',
  'https://video-storyteller-dev.firebaseapp.com',
  'https://video-storyteller.web.app',
  'https://video-storyteller.firebaseapp.com',
];

export const app = express();

app.use(
  cors({
    origin: allowedOrigins,
  }),
);

app.all('/token', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.status(410).json({
    error: 'gone',
    message:
      'Public token minting has been removed. Use the authenticated iconfinderSearch endpoint.',
  });
});

if (require.main === module) {
  const port = process.env.PORT || 3001;
  app.listen(port, () => {
    console.log('http://localhost:' + port);
  });
}
