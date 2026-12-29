import React from 'react';
import ReactDOM from 'react-dom/client';
import { registerSplatStageElement } from '@splatstage/player';
import App from './App';
import './index.css';

registerSplatStageElement();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
