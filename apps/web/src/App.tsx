import { useEffect, useState } from "react";

export default function App() {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  const fetchData = async () => {
    setLoading(true);
    const [health, ready] = await Promise.all([
      fetch("/healthz").then(r => r.json()),
      fetch("/readyz").then(r => r.json().catch(() => ({postgres:{ok:false}, mongo:{ok:false}, worker:{ok:false}})))
    ]);
    setData({ health, ready });
    setLoading(false);
  };

  useEffect(() => { fetchData(); }, []);

  return (
    <div>
      <h1>IronLedger Status</h1>
      <button onClick={fetchData}>Refresh</button>
      {loading ? <p>Loading...</p> : (
        <pre>{JSON.stringify(data, null, 2)}</pre>
      )}
    </div>
  );
}
