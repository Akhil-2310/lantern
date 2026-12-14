import { StrictMode, lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import "@rainbow-me/rainbowkit/styles.css";
import "./index.css";
import { RainbowKitProvider, lightTheme } from "@rainbow-me/rainbowkit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WagmiProvider } from "wagmi";
import { wagmiConfig } from "./lib/wagmi";

const App = lazy(() => import("./App.tsx"));
const queryClient = new QueryClient();
const Sandbox = lazy(() => import("./Sandbox.tsx"));
const sandbox = import.meta.env.DEV && location.hash === "#city";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <RainbowKitProvider
          theme={lightTheme({ accentColor: "#1c1d26", accentColorForeground: "#ffffff", borderRadius: "large", fontStack: "system" })}
          modalSize="compact"
          appInfo={{ appName: "Lantern" }}
        >
          <Suspense fallback={null}>{sandbox ? <Sandbox /> : <App />}</Suspense>
        </RainbowKitProvider>
      </QueryClientProvider>
    </WagmiProvider>
  </StrictMode>,
);
