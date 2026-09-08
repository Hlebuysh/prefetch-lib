// Логика всплывающего окна расширения: показывает размер обученной модели
// и позволяет сбросить накопленную статистику переходов.

const STORAGE_KEY = 'webprefetch.transitions';

function render() {
  chrome.runtime.sendMessage({ type: 'stats' }, (s) => {
    if (!s) return;
    document.getElementById('states').textContent = s.states;
    document.getElementById('edges').textContent = s.edges;
    document.getElementById('sized').textContent = s.sized;
  });
}

document.getElementById('reset').addEventListener('click', async () => {
  await chrome.storage.local.set({ [STORAGE_KEY]: {} });
  chrome.runtime.reload();
});

render();
