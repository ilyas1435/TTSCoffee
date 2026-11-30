import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";

const savedTheme = localStorage.getItem("kitabsawt-theme");
document.documentElement.classList.toggle("dark", savedTheme !== "light");

createRoot(document.getElementById("root")!).render(<App />);
