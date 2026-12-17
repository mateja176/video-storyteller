import firebaseApp from 'firebase/app';
import 'firebase/firestore';
import 'firebase/performance';
import { env } from '../env';

const { firebaseConfig } = env;

export const firebase = firebaseApp.initializeApp(firebaseConfig);

if (
  process.env.NODE_ENV === 'development' &&
  firebaseConfig.projectId === 'demo-video-storyteller' &&
  process.env.REACT_APP_BROWSER_TEST === 'true'
) {
  firebase.firestore().settings({ host: '127.0.0.1:8211', ssl: false });
}

if (process.env.NODE_ENV === 'production') {
  firebase.performance();
}
