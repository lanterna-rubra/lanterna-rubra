import "./styles.css";
// Before anything is drawn: the appearance that was chosen here last time.
import "./theme.ts";

import { render } from "@solidjs/web";

import { App } from "./app.tsx";

render(() => <App />, document.getElementById("app") as HTMLElement);
