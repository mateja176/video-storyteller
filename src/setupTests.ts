import '@testing-library/jest-dom/extend-expect';
// @ts-ignore
import registerRequireContextHook from 'babel-plugin-require-context-hook/register';
import 'jest-canvas-mock';
import 'matchmedia-polyfill';
import 'matchmedia-polyfill/matchMedia.addListener';
import 'polyfill-object.fromentries';
import 'react-stripe-elements';

registerRequireContextHook();
