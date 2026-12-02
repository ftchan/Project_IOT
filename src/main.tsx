import { createRoot } from "react-dom/client";
import { App } from "./App";
import { syncThemeClass } from "./ui/theme";
import "./endfield.css";
import "./library.css";
import "./styles.css";

syncThemeClass();

createRoot(document.getElementById("root")!).render(<App />);
