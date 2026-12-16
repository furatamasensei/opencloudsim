// Temporary diagnostic: does the tunnel deliver small messages as they are produced, or batch them?
export default defineEventHandler(async (event) => {
  setHeader(event, 'content-type', 'text/plain; charset=utf-8');
  setHeader(event, 'cache-control', 'no-store');
  const encoder = new TextEncoder();
  let i = 0;
  const stream = new ReadableStream({
    async pull(controller) {
      if (i >= 200) {
        controller.close();
        return;
      }
      await new Promise((r) => setTimeout(r, 15));
      controller.enqueue(encoder.encode(JSON.stringify({ i, t: Date.now() }) + '\n'));
      i++;
    },
  });
  return stream;
});
