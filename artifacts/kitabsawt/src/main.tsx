import { createRoot } from "react-dom/client";
import { setBaseUrl } from "@workspace/api-client-react";
import App from "./App";
import { API_BASE_PATH } from "./lib/api";
import "./index.css";

setBaseUrl(API_BASE_PATH || null);

const savedTheme = localStorage.getItem("kitabsawt-theme");
document.documentElement.classList.toggle("dark", savedTheme !== "light");

createRoot(document.getElementById("root")!).render(<App />);
