import './zod-config.ts';
import { createRoot } from 'react-dom/client';
import { App, type Bridge } from './App.tsx';
import '@fontsource-variable/geist/wght.css';
import './app.css';

const bridge = (window as unknown as { guildwise: Bridge }).guildwise;
const el = document.getElementById('root');
if (el) createRoot(el).render(<App bridge={bridge} />);
