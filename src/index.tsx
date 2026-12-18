import React from 'react';
import { hydrate, render } from 'react-dom';
import App from './App';
import './index.css';

const root = document.getElementById('root');

const renderOrHydrate = root && root.children.length ? hydrate : render;

renderOrHydrate(<App />, root);
