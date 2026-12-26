import '../layers.css';
import '../ui.css';
import { createRoot } from 'react-dom/client';
import { StyleguideSpecimen } from './StyleguideSpecimen';

const mount = document.getElementById('styleguideRoot');
if (mount) {
  createRoot(mount).render(<StyleguideSpecimen />);
}
