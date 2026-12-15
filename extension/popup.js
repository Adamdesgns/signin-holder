chrome.runtime.sendMessage({ t: 'pending' }, (answer) => {
  const ok = !chrome.runtime.lastError && answer;
  document.getElementById('state').textContent = !ok || !answer.up ? 'not running' : answer.known ? 'running, and it knows this Edge' : 'running, but it did not recognise this Edge';
});
