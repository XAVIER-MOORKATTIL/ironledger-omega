import { useState } from 'react';
import { errorMessage, runDsaAudit, verifyMerkleProof } from '../api';

export default function DsaTab() {
  const [dsaTask, setDsaTask] = useState<'cycles' | 'subset_sum' | 'streaming' | 'fuzzy' | 'merkle'>('cycles');
  const [result, setResult] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [merkleItems, setMerkleItems] = useState('tx1,tx2,tx3,tx4');
  const [merkleVerifyItem, setMerkleVerifyItem] = useState('tx1');
  const [merkleVerifyRoot, setMerkleVerifyRoot] = useState('');
  const [verifyResult, setVerifyResult] = useState<boolean | null>(null);

  const handleRun = async () => {
    setLoading(true);
    setError(null);
    setVerifyResult(null);
    try {
      if (dsaTask === 'merkle') {
        const items = merkleItems.split(',').map((s) => s.trim()).filter(Boolean);
        const res = await verifyMerkleProof({ items, action: 'root' });
        setResult(res);
        if (res.root) setMerkleVerifyRoot(String(res.root));
      } else {
        let payload: Record<string, unknown> = { task: dsaTask };
        if (dsaTask === 'cycles') {
          payload = { task: 'cycles', graph: { A: ['B'], B: ['C', 'D'], C: ['A'], D: ['E'] } };
        } else if (dsaTask === 'subset_sum') {
          payload = { task: 'subset_sum', targetMinor: 5000, invoices: [{ invoiceId: 'inv-1', amountMinor: 2000 }, { invoiceId: 'inv-2', amountMinor: 3000 }, { invoiceId: 'inv-3', amountMinor: 1000 }] };
        } else if (dsaTask === 'streaming') {
          payload = { task: 'streaming', utrList: ['UTR001', 'UTR002', 'UTR001', 'UTR003'] };
        } else if (dsaTask === 'fuzzy') {
          payload = { task: 'fuzzy', narration: 'NEFT/HDFC/ACME CORP P LTD', vendors: ['ACME Corp', 'Beta Industries', 'Acme Corporation'] };
        }
        const res = await runDsaAudit(payload);
        setResult(res);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyProof = async () => {
    try {
      const items = merkleItems.split(',').map((s) => s.trim()).filter(Boolean);
      const idx = items.indexOf(merkleVerifyItem);
      if (idx === -1) {
        setError('Item not found in Merkle items list');
        return;
      }
      const proofRes = await verifyMerkleProof({ items, action: 'proof', index: idx });
      const verifyRes = await verifyMerkleProof({ items, action: 'verify', item: merkleVerifyItem, proof: proofRes.proof, root: merkleVerifyRoot });
      setVerifyResult(Boolean(verifyRes.valid));
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div className="tab-stack">
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Trap 5 DSA Kernels &amp; Merkle Trees</h2>
            <p className="muted">Iterative Tarjan SCCs, Split-settlement subset sum, Bloom/CMS/HLL streaming, Aho-Corasick fuzzy matching, and SHA-256 Merkle proofs.</p>
          </div>
          <div className="toolbar">
            <select aria-label="DSA task" value={dsaTask} onChange={(e) => setDsaTask(e.target.value as any)}>
              <option value="cycles">Tarjan SCCs &amp; Cycles</option>
              <option value="subset_sum">Split-Settlement Subset Sum</option>
              <option value="streaming">Streaming UTR Pre-screen</option>
              <option value="fuzzy">Fuzzy Bank Narration Matching</option>
              <option value="merkle">Merkle Tree &amp; Proofs</option>
            </select>
            <button type="button" className="btn btn-primary btn-sm" disabled={loading} onClick={() => void handleRun()}>
              {loading ? 'Running...' : 'Run DSA Kernel'}
            </button>
          </div>
        </div>

        {error && <div className="alert alert-error">{error}</div>}

        {dsaTask === 'merkle' && (
          <div className="card-grid-4 mt-md">
            <label>
              Merkle Items (comma-separated):
              <input type="text" value={merkleItems} onChange={(e) => setMerkleItems(e.target.value)} />
            </label>
            <label>
              Verify Item:
              <input type="text" value={merkleVerifyItem} onChange={(e) => setMerkleVerifyItem(e.target.value)} />
            </label>
            <label>
              Root Hash:
              <input type="text" value={merkleVerifyRoot} onChange={(e) => setMerkleVerifyRoot(e.target.value)} />
            </label>
            <div style={{ alignSelf: 'flex-end' }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleVerifyProof()}>
                Verify Proof
              </button>
            </div>
          </div>
        )}

        {verifyResult !== null && (
          <div className="mt-md">
            <p>
              Merkle Inclusion Proof Verification:{' '}
              <span className={verifyResult ? 'pill pill-ok' : 'pill pill-err'}>
                {verifyResult ? 'Valid Proof' : 'Invalid Proof'}
              </span>
            </p>
          </div>
        )}

        {result && (
          <div className="mt-md">
            <h3>Kernel Output ({dsaTask})</h3>
            <pre className="mono code-box">{JSON.stringify(result, null, 2)}</pre>
          </div>
        )}
      </section>
    </div>
  );
}
