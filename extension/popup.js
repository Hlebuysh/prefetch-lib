// Логика всплывающего окна расширения: показывает размер обученной модели
// и позволяет сбросить накопленную статистику переходов.

const STORAGE_KEY = 'webprefetch.transitions';

async function render() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const t = data[STORAGE_KEY] || {};
  const states = Object.keys(t).length;
  const edges = Object.values(t).reduce(
    (sum, m) => sum + Object.keys(m).length,
    0
  );
  document.getElementById('states').textContent = states;
  document.getElementById('edges').textContent = edges;
}

document.getElementById('reset').addEventListener('click', async () => {
  await chrome.storage.local.set({ [STORAGE_KEY]: {} });
  render();
});

render();
