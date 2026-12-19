import { combineEpics } from 'redux-observable';
import auth from './auth';
import canvas from './canvas';
import images from './images';
import storage from './storage';

export const epic = combineEpics(
  ...auth,
  ...images,
  ...storage,
  ...canvas,
);
