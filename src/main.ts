import "@fontsource/fraunces/latin-500.css";
import "@fontsource/fraunces/latin-600.css";
import "@fontsource/source-sans-3/latin-400.css";
import "@fontsource/source-sans-3/latin-600.css";
import "./styles.css";
import { App } from "./app";

const root = document.getElementById("app");
if (!root) throw new Error("Missing #app");
new App(root).start();
