/*
 * Refraction for the message bar in the Cristal theme. A displacement map the size of the bar
 * tells an SVG filter how far to bend the backdrop at each pixel: nothing in the middle, more
 * towards the rim, slightly different per colour channel.
 */
const SVG = "http://www.w3.org/2000/svg";
const FILTER_ID = "cristal-lens";
const RIM = 24;
const STRENGTH = 70;
const CHANNELS = ["1 0 0 0 0  0 0 0 0 0  0 0 0 0 0", "0 0 0 0 0  0 1 0 0 0  0 0 0 0 0", "0 0 0 0 0  0 0 0 0 0  0 0 1 0 0"];

function displacementMap(width: number, height: number, radius: number): string {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  const image = ctx.createImageData(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const px = x + 0.5 - width / 2;
      const py = y + 0.5 - height / 2;
      const qx = Math.abs(px) - (width / 2 - radius);
      const qy = Math.abs(py) - (height / 2 - radius);
      const corner = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
      const distance = corner + Math.min(Math.max(qx, qy), 0) - radius;
      let nx: number;
      let ny: number;
      if (qx > 0 && qy > 0) {
        nx = qx / corner;
        ny = qy / corner;
      } else {
        nx = qx > qy ? 1 : 0;
        ny = 1 - nx;
      }
      const depth = Math.min(1, Math.max(0, 1 + distance / RIM));
      const bend = (1 - Math.sqrt(1 - depth ** 2.2)) * 127.5;
      const at = (y * width + x) * 4;
      image.data[at] = 127.5 - nx * Math.sign(px) * bend;
      image.data[at + 1] = 127.5 - ny * Math.sign(py) * bend;
      image.data[at + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvas.toDataURL();
}

function node(name: string, attrs: Record<string, string | number>): SVGElement {
  const el = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  return el;
}

function drawFilter(width: number, height: number, radius: number) {
  const box = { x: 0, y: 0, width, height };
  const filter = node("filter", {
    ...box,
    id: FILTER_ID,
    filterUnits: "userSpaceOnUse",
    "color-interpolation-filters": "sRGB",
  });
  filter.append(node("feImage", { ...box, href: displacementMap(width, height, radius), preserveAspectRatio: "none", result: "map" }));
  CHANNELS.forEach((rows, i) => {
    filter.append(
      node("feDisplacementMap", {
        in: "SourceGraphic", in2: "map", scale: STRENGTH * (1 + i * 0.09),
        xChannelSelector: "R", yChannelSelector: "G", result: `bent${i}`,
      }),
      node("feColorMatrix", { in: `bent${i}`, values: `${rows}  0 0 0 1 0`, result: `channel${i}` }),
    );
  });
  filter.append(
    node("feBlend", { in: "channel0", in2: "channel1", mode: "screen", result: "two" }),
    node("feBlend", { in: "two", in2: "channel2", mode: "screen" }),
  );

  let svg = document.getElementById("cristal-defs");
  if (!svg) {
    svg = node("svg", { id: "cristal-defs", width: 0, height: 0, "aria-hidden": "true", style: "position:absolute" }) as unknown as HTMLElement;
    document.body.append(svg);
  }
  svg.replaceChildren(filter);
}

/** Ref for the message bar: keeps the filter the size of the bar while the lens is on. */
export function lensRef(el: HTMLElement | null) {
  if (!el || typeof ResizeObserver !== "function") return;
  const root = document.documentElement;
  let drawn = "";
  const update = () => {
    if (root.dataset.lens !== "on") return;
    const width = Math.round(el.offsetWidth);
    const height = Math.round(el.offsetHeight);
    const radius = Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0, width / 2, height / 2);
    const key = `${width}x${height}x${radius}`;
    if (!width || !height || key === drawn) return;
    drawn = key;
    drawFilter(width, height, radius);
    el.dataset.lensReady = "";
  };
  const size = new ResizeObserver(update);
  size.observe(el);
  const theme = new MutationObserver(update);
  theme.observe(root, { attributes: true, attributeFilter: ["data-lens", "data-look"] });
  return () => {
    size.disconnect();
    theme.disconnect();
  };
}
