import { render } from "solid-js/web";
import App from "../App";
import { PwaControls } from "./PwaControls";
import "../index.css";
import "./web.css";
import { initWebViewport } from "../lib/web-viewport";

initWebViewport();

const root = document.getElementById("root");
if (root) render(() => <App><PwaControls /></App>, root);
