// A ```diagram block: boxes and labelled arrows laid out from the nodes and edges alone (shared/reportBlocks'
// layered layout), its groups as bands under small-capital labels, highlighted nodes in the first series colour.
// Left to right when it fits the report; top to bottom when it doesn't; scaled down only past that.
import { memo, useMemo } from "react";
import { layoutDiagram, type DiagramLayout, type DiagramNode, type ReportDiagram } from "../../../shared/reportBlocks";
import { fitText, textWidth, useWidth } from "./hooks";
import { Heading } from "./parts";
import r from "./report.module.css";

const TITLE = 13;
const SUB = 12;
const PAD = 14;
const MIN_W = 96;
const MAX_W = 240;

function nodeSize(node: DiagramNode) {
  const w = Math.max(textWidth(node.label, TITLE, 600), node.sub !== undefined ? textWidth(node.sub, SUB) : 0) + PAD * 2;
  return { w: Math.ceil(Math.min(MAX_W, Math.max(MIN_W, w))), h: node.sub !== undefined ? 52 : 38 };
}

const labelSize = (text: string) => ({ w: Math.ceil(textWidth(text, SUB)) + 8, h: 16 });

function layoutFor(d: ReportDiagram, width: number): DiagramLayout {
  const wide = layoutDiagram(d, { direction: "right", nodeSize, labelSize });
  if (wide.width <= width) return wide;
  const tall = layoutDiagram(d, { direction: "down", nodeSize, labelSize });
  return tall.width < wide.width ? tall : wide;
}

function said(d: ReportDiagram): string {
  const name = new Map(d.nodes.map((n) => [n.id, n.label]));
  const links = d.edges.map((e) => `${name.get(e.from) ?? e.from} to ${name.get(e.to) ?? e.to}${e.label !== undefined ? ` (${e.label})` : ""}`);
  return `${d.title ?? "Diagram"}: ${d.nodes.map((n) => n.label).join(", ")}. ${links.join("; ")}.`;
}

export const DiagramView = memo(function DiagramView({ diagram }: { diagram: ReportDiagram }) {
  const [box, width] = useWidth<HTMLDivElement>();
  const lay = useMemo(() => (width > 0 ? layoutFor(diagram, width) : undefined), [diagram, width]);
  return (
    <div className={r.block}>
      <Heading title={diagram.title} subtitle={diagram.subtitle} />
      <div ref={box} className={r.diagram}>
        {lay === undefined ? null : (
          <svg
            role="img"
            aria-label={said(diagram)}
            viewBox={`-2 -2 ${String(lay.width + 4)} ${String(lay.height + 4)}`}
            width={Math.min(width, lay.width + 4)}
            height={lay.width + 4 > width ? ((lay.height + 4) * width) / (lay.width + 4) : lay.height + 4}
          >
            {lay.groups.map((g) => (
              <text key={g.group.id} className={r.bandLabel} x={g.x} y={g.labelY + 12}>
                {g.group.label.toUpperCase()}
              </text>
            ))}
            {lay.edges.map((e, i) => (
              <g key={i}>
                <path className={r.edge} d={e.path} />
                <path className={r.arrow} d={e.arrow} />
              </g>
            ))}
            {lay.edges.map((e, i) =>
              e.label === undefined ? null : (
                <text key={i} className={r.edgeLabel} x={e.label.x} y={e.label.y} dy="0.34em" textAnchor="middle">
                  {e.label.text}
                </text>
              ),
            )}
            {lay.nodes.map(({ node, x, y, w, h }) => {
              const cx = x + w / 2;
              const room = w - PAD * 2 + 8;
              return (
                <g key={node.id}>
                  <rect className={node.highlight ? r.nodeHot : r.node} x={x + 0.5} y={y + 0.5} width={w - 1} height={h - 1} rx={8} />
                  <text
                    className={r.nodeTitle}
                    x={cx}
                    y={node.sub !== undefined ? y + 21 : y + h / 2}
                    dy={node.sub !== undefined ? undefined : "0.34em"}
                    textAnchor="middle"
                  >
                    {fitText(node.label, room, TITLE, 600)}
                  </text>
                  {node.sub !== undefined ? (
                    <text className={r.nodeSub} x={cx} y={y + 38} textAnchor="middle">
                      {fitText(node.sub, room, SUB)}
                    </text>
                  ) : null}
                </g>
              );
            })}
          </svg>
        )}
      </div>
    </div>
  );
});
