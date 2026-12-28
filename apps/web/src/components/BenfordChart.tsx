import type { BenfordDigit } from '../types';

interface BenfordChartProps {
  digits: BenfordDigit[];
  showObserved: boolean;
}

export default function BenfordChart({ digits, showObserved }: BenfordChartProps) {
  const width = 680;
  const height = 240;
  const padLeft = 44;
  const padRight = 20;
  const padTop = 20;
  const padBottom = 38;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const pctVals = digits.flatMap((d) => [
    Number(d.expectedPct) || 0,
    showObserved && d.observedPct ? Number(d.observedPct) || 0 : 0,
  ]);
  const maxPct = Math.max(35, ...pctVals) * 1.1;
  const groupW = plotW / 9;
  const barW = showObserved ? groupW * 0.34 : groupW * 0.52;
  const gridTicks = [0, 10, 20, 30, Math.round(maxPct)];

  return (
    <div className="chart-wrap">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="benford-svg"
        role="img"
        aria-label="Benford first-digit distribution comparison"
      >
        {gridTicks.map((tick) => {
          const y = padTop + plotH - (tick / maxPct) * plotH;
          if (y < padTop - 2) return null;
          return (
            <g key={tick}>
              <line x1={padLeft} y1={y} x2={width - padRight} y2={y} className="chart-grid" />
              <text x={padLeft - 8} y={y + 4} textAnchor="end" className="chart-axis-text">
                {tick}%
              </text>
            </g>
          );
        })}

        <line x1={padLeft} y1={padTop + plotH} x2={width - padRight} y2={padTop + plotH} className="chart-axis" />

        {digits.map((item, idx) => {
          const expPct = Math.max(0, Number(item.expectedPct) || 0);
          const obsPct = showObserved && item.observedPct ? Math.max(0, Number(item.observedPct) || 0) : 0;
          const expH = (expPct / maxPct) * plotH;
          const obsH = (obsPct / maxPct) * plotH;
          const cx = padLeft + idx * groupW + groupW / 2;
          const expX = showObserved ? cx - barW - 2 : cx - barW / 2;
          const obsX = cx + 2;

          return (
            <g key={item.digit}>
              <rect
                x={expX}
                y={padTop + plotH - expH}
                width={barW}
                height={Math.max(1, expH)}
                rx="3"
                className="bar-expected"
              >
                <title>{`Digit ${item.digit} Expected: ${item.expectedPct}%`}</title>
              </rect>
              {showObserved && (
                <rect
                  x={obsX}
                  y={padTop + plotH - obsH}
                  width={barW}
                  height={Math.max(1, obsH)}
                  rx="3"
                  className="bar-observed"
                >
                  <title>{`Digit ${item.digit} Observed: ${item.observedPct ?? '0'}% (${item.observed})`}</title>
                </rect>
              )}
              <text x={cx} y={height - 14} textAnchor="middle" className="chart-digit-label">
                {item.digit}
              </text>
            </g>
          );
        })}
      </svg>
      <div className="chart-legend">
        <span className="legend-item"><span className="legend-swatch swatch-expected" />Benford Expected %</span>
        {showObserved && (
          <span className="legend-item"><span className="legend-swatch swatch-observed" />Ledger Observed %</span>
        )}
      </div>
    </div>
  );
}