// Keep Vite's eager URL imports out of the dev server's /models proxy.
export default import.meta.glob<string>("../../models/monitor/*.glb", {
  eager: true, query: "?url", import: "default",
});
