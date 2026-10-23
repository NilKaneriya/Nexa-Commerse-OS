import { Link, useSearchParams } from 'react-router-dom';
import { api, money, pct } from '../api';
import { useWs } from '../auth';
import type { Economics } from '../types';
import { Async, BandBadge, Notice, useAsync } from '../ui';

export function Compare() {
  const ws = useWs();
  const [params] = useSearchParams();
  const ids = params.get('ids') ?? '';
  const state = useAsync(() => api<{ items: Economics[] }>(`${ws}/products/compare?ids=${encodeURIComponent(ids)}`), [ws, ids]);

  return (
    <>
      <p><Link to="/products">← Products</Link></p>
      <div className="page-header"><div><h1>Compare products</h1><p className="page-desc">Selected products side by side: cost, margin, break-even CPA and score.</p></div></div>
      <Notice kind="info">Compared with default assumptions and each product's lowest landed-cost quote. Open a product to test your own assumptions.</Notice>
      <Async state={state}>
        {({ items }) => (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Metric</th>{items.map((i) => <th key={i.productId}><Link to={`/products/${i.productId}`}>{i.name}</Link></th>)}</tr></thead>
              <tbody>
                <tr><td>Selling price</td>{items.map((i) => <td key={i.productId}>{money(i.sellingPriceAed)}</td>)}</tr>
                <tr><td>Landed cost</td>{items.map((i) => <td key={i.productId}>{money(i.costs.landedCostAed)}</td>)}</tr>
                <tr><td>Gross margin</td>{items.map((i) => <td key={i.productId}>{pct(i.costs.grossMarginPct)}</td>)}</tr>
                <tr><td>Break-even CPA</td>{items.map((i) => <td key={i.productId}>{money(i.costs.breakEvenCpaAed)}</td>)}</tr>
                <tr><td>Estimated CPA (assumed)</td>{items.map((i) => <td key={i.productId}>{money(i.costs.estimatedCpaAed)}</td>)}</tr>
                <tr><td>Net profit/order after ads</td>{items.map((i) => <td key={i.productId} className={(i.costs.netProfitPerOrderAed ?? 0) < 0 ? 'neg' : 'pos'}>{money(i.costs.netProfitPerOrderAed)}</td>)}</tr>
                <tr><td>Score</td>{items.map((i) => <td key={i.productId}><strong>{i.score.total.toFixed(1)}</strong> <BandBadge band={i.score.band} /></td>)}</tr>
                <tr><td>Confidence</td>{items.map((i) => <td key={i.productId}>{(i.score.confidence * 100).toFixed(0)}%</td>)}</tr>
              </tbody>
            </table>
          </div>
        )}
      </Async>
    </>
  );
}
