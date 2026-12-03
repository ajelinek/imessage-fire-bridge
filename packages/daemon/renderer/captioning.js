// The Captioning window's script (F008), plain JS with no framework: it shows each snapshot of the saved choice main
// sends (the preload's window.captioning), enables the command field only for Custom, sends Save (also Enter) to main
// and shows main's answer in the status line, and closes the window on Escape. Main checks every save; nothing here is
// trusted.
const form = document.getElementById('captioning');
const command = document.getElementById('custom-command');
const status = document.getElementById('status');
const captioners = [...form.querySelectorAll('input[name="captioner"]')];

/** The captioner the owner has selected. */
function chosen() {
  return captioners.find((radio) => radio.checked)?.value ?? 'off';
}

/** The command field can be used only while Custom is selected. */
function updateCommandField() {
  command.disabled = chosen() !== 'custom';
}

window.captioning.onSnapshot((snapshot) => {
  for (const radio of captioners) radio.checked = radio.value === snapshot.captioner;
  command.value = snapshot.customCommand;
  updateCommandField();
});

form.addEventListener('change', updateCommandField);

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  status.textContent = '';
  const answer = await window.captioning.save({ captioner: chosen(), customCommand: command.value });
  status.textContent = answer.message;
  status.classList.toggle('error', !answer.saved);
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') window.close();
});
