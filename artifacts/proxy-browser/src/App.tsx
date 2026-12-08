import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import Browser from "@/pages/Browser";

const queryClient = new QueryClient();

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <Browser />
    </QueryClientProvider>
  );
}

export default App;
