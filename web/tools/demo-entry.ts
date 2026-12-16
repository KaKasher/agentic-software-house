import { mountDemo } from '../src/demo';

const embeddedData = document.getElementById('duck-demo-data');
if (!embeddedData?.textContent) throw new Error('Standalone demo data is missing.');

(window as Window & { __DUCK_DEMO_DATA__?: unknown }).__DUCK_DEMO_DATA__ = JSON.parse(embeddedData.textContent);
embeddedData.remove();

void mountDemo().catch((error: unknown) => {
  console.error(error);
  const alert = document.createElement('p');
  alert.setAttribute('role', 'alert');
  alert.textContent = 'The Duck Software House demo could not start.';
  document.getElementById('app')?.replaceChildren(alert);
});
