import "./styles.css";

import { render } from "@solidjs/web";

import { App } from "./app.tsx";

render(() => <App />, document.getElementById("app") as HTMLElement);
