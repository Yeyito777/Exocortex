// Worker: pings the daemon every 5 ms on its own socket and thread. The round trip is what any client waits.
import net from "node:net";
let samples: number[] = [];
let socket: net.Socket;
let sentAt = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let on = false;
const ping = () => { if (!on) return; sentAt = performance.now(); socket.write('{"type":"ping","reqId":"probe"}\n'); };
self.onmessage = (event: MessageEvent) => {
  const m = event.data;
  if (m.path) {
    socket = net.connect(m.path, () => postMessage("ready"));
    let tail = "";
    socket.on("data", chunk => {
      tail += chunk.toString("latin1");
      if (!tail.includes('"probe"')) { if (tail.length > 1 << 20) tail = tail.slice(-4096); return; }
      tail = "";
      if (sentAt) samples.push(performance.now() - sentAt);
      sentAt = 0;
      clearTimeout(timer); timer = setTimeout(ping, 5);
    });
  } else if (m === "start") { samples = []; on = true; if (!sentAt) ping(); }
  else if (m === "stop") {
    on = false;
    // A stall still in progress counts for as long as it has lasted.
    if (sentAt) samples.push(performance.now() - sentAt);
    postMessage(samples);
  }
};
