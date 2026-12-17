import { combineEpics } from 'redux-observable';
import auth from './auth';
import canvas from './canvas';
import count from './count';
import { fetchImages } from './imageLibrary';
import images from './images';
import storage from './storage';

export const epic = combineEpics(
  ...auth,
  ...count,
  ...images,
  fetchImages,
  ...storage,
  ...canvas,
);
