// Sound effects disabled per user request: silent UI throughout the entire application

export const SoundEffects = {
  startRinging() {
    if ('vibrate' in navigator) {
      navigator.vibrate([400, 200, 400, 200, 800]);
    }
  },

  stopRinging() {
    if ('vibrate' in navigator) {
      navigator.vibrate(0);
    }
  },
};
