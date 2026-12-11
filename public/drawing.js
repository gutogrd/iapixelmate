import { drawingLabels } from './project.js';

function clamp(value) {
  return Math.min(100, Math.max(0, value));
}

function bounds(value, minSize) {
  const size = Math.max(value[1] - value[0], minSize);
  return [Math.min(value[0], 100 - size), size];
}

export function setupDrawing({ canvas, preview, tools, textInput, onCreate, onError }) {
  const ctx = canvas.getContext('2d');
  const buttons = tools.querySelectorAll('[data-tool]');
  const textField = textInput.closest('label');
  let tool = 'select';
  let gesture;
  let elements = [];

  function point(event) {
    const area = canvas.getBoundingClientRect();
    return [
      Number(clamp((event.clientX - area.left) / area.width * 100).toFixed(2)),
      Number(clamp((event.clientY - area.top) / area.height * 100).toFixed(2)),
    ];
  }

  function buildShape({ type, points, text }) {
    const xs = points.map(([x]) => x);
    const ys = points.map(([, y]) => y);
    const horizontal = [Math.min(...xs), Math.max(...xs)];
    const vertical = [Math.min(...ys), Math.max(...ys)];
    let [x, width] = bounds(horizontal, type === 'text' ? 18 : 2);
    let [y, height] = bounds(vertical, type === 'text' ? 6 : 2);
    if (type === 'rectangle' || type === 'circle') {
      const ratio = preview.clientWidth / preview.clientHeight;
      const size = Math.min(Math.max(width * ratio, height), 100 * ratio, 100);
      width = size / ratio;
      height = size;
      x = Math.max(0, Math.min(100 - width, points[0][0] - (points.at(-1)[0] < points[0][0] ? width : 0)));
      y = Math.max(0, Math.min(100 - height, points[0][1] - (points.at(-1)[1] < points[0][1] ? height : 0)));
    }
    const annotation = { type };
    if (type === 'pencil') annotation.points = points.length > 1 ? points : [points[0], points[0]];
    if (type === 'arrow') annotation.points = [points[0], points.at(-1)];
    if (type === 'text') annotation.text = text;
    return { x, y, width, height, annotation };
  }

  function paint(shape, width, height) {
    const { type, points, text } = shape.annotation;
    const x = shape.x * width / 100;
    const y = shape.y * height / 100;
    const w = shape.width * width / 100;
    const h = shape.height * height / 100;
    ctx.beginPath();
    ctx.setLineDash(type === 'mark' ? [5, 4] : []);
    if (type === 'pencil' || type === 'arrow') {
      const path = points.map(([px, py]) => [px * width / 100, py * height / 100]);
      ctx.moveTo(...path[0]);
      path.slice(1).forEach((p) => ctx.lineTo(...p));
      if (type === 'arrow') {
        const end = path.at(-1);
        const angle = Math.atan2(end[1] - path[0][1], end[0] - path[0][0]);
        for (const side of [-1, 1]) {
          ctx.moveTo(...end);
          ctx.lineTo(end[0] - 12 * Math.cos(angle + side * .55), end[1] - 12 * Math.sin(angle + side * .55));
        }
      }
    } else if (type === 'circle') {
      ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
    } else if (type === 'text') {
      ctx.font = '600 ' + Math.max(12, Math.min(26, h * .65)) + 'px Inter, sans-serif';
      ctx.textBaseline = 'middle';
      ctx.strokeText(text, x + 3, y + h / 2, Math.max(1, w - 6));
      ctx.fillText(text, x + 3, y + h / 2, Math.max(1, w - 6));
      return;
    } else {
      ctx.rect(x, y, w, h);
    }
    ctx.stroke();
  }

  function refresh() {
    const width = preview.clientWidth;
    const height = preview.clientHeight;
    if (!width || !height) return;
    const scale = Math.min(window.devicePixelRatio || 1, 2048 / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.setTransform(w / width, 0, 0, h / height, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#79e5d6';
    ctx.fillStyle = '#f4f7f8';
    ctx.shadowColor = '#090909';
    ctx.shadowBlur = 3;
    for (const element of elements) {
      if (element.annotation) paint(element, width, height);
    }
    if (gesture) paint(buildShape(gesture), width, height);
  }

  function selectTool(next) {
    gesture = undefined;
    tool = next;
    preview.parentElement.dataset.tool = next;
    canvas.dataset.drawing = String(Object.hasOwn(drawingLabels, next));
    textField.hidden = next !== 'text';
    buttons.forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.tool === next)));
    refresh();
  }

  tools.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-tool]');
    if (!button || button.disabled) return;
    selectTool(button.dataset.tool);
    if (tool === 'text') textInput.focus();
  });

  canvas.addEventListener('pointerdown', (event) => {
    if (!Object.hasOwn(drawingLabels, tool) || event.button !== 0 || gesture) return;
    const text = textInput.value.trim();
    if (tool === 'text' && !text) {
      onError('Escreva o texto antes de posicioná-lo na imagem.');
      textInput.focus();
      return;
    }
    gesture = { pointerId: event.pointerId, type: tool, points: [point(event)], text };
    canvas.setPointerCapture(event.pointerId);
    refresh();
  });

  function extend(event) {
    const next = point(event);
    const points = gesture.points;
    if (gesture.type !== 'pencil') {
      points[1] = next;
    } else if (points.length === 128) {
      points[127] = next;
    } else if (points.length === 1 || Math.hypot(next[0] - points.at(-1)[0], next[1] - points.at(-1)[1]) >= .25) {
      points.push(next);
    }
  }

  canvas.addEventListener('pointermove', (event) => {
    if (gesture?.pointerId !== event.pointerId) return;
    extend(event);
    refresh();
  });
  canvas.addEventListener('pointerup', (event) => {
    if (gesture?.pointerId !== event.pointerId) return;
    extend(event);
    const shape = buildShape(gesture);
    const label = drawingLabels[tool];
    selectTool('select');
    onCreate({ ...shape, label });
  });
  canvas.addEventListener('lostpointercapture', () => {
    gesture = undefined;
    refresh();
  });
  new ResizeObserver(refresh).observe(preview);

  return {
    selectTool,
    render(next) {
      elements = next;
      refresh();
    },
    reset() {
      selectTool('select');
    },
  };
}
