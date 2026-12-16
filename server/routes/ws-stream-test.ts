// Temporary diagnostic twin of /api/stream-test: same payload shape over the WebSocket transport.
export default defineWebSocketHandler({
  open(peer) {
    let i = 0;
    const timer = setInterval(() => {
      if (i >= 200) {
        clearInterval(timer);
        return;
      }
      try {
        peer.send(JSON.stringify({ i, t: Date.now() }));
      } catch {}
      i++;
    }, 15);
    peer.context.timer = timer;
  },
  close(peer) {
    const timer = peer.context.timer;
    if (timer) clearInterval(timer as ReturnType<typeof setInterval>);
  },
});
