import { renderPdfPage } from "./pdf.js";
import { layoutFromOcr } from "./pdf-selection.js";

const assets = new URL("./ocr/", import.meta.url);
let runtime;
let worker;
let queue = Promise.resolve();

function loadRuntime() {
  if (!runtime) {
    runtime = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = new URL("tesseract.min.js", assets).href;
      script.onload = () => window.Tesseract ? resolve(window.Tesseract) : reject(new Error("无法加载本机文字识别组件。"));
      script.onerror = () => {
        script.remove();
        reject(new Error("无法加载本机文字识别组件。"));
      };
      document.head.append(script);
    }).catch(error => {
      runtime = null;
      throw error;
    });
  }
  return runtime;
}

async function getWorker() {
  if (worker) return worker;
  const engine = await loadRuntime();
  worker = await engine.createWorker(["chi_sim", "eng"], 1, {
    workerPath: new URL("worker.min.js", assets).href,
    corePath: new URL("core/", assets).href,
    langPath: new URL("lang", assets).href,
    workerBlobURL: false,
    cacheMethod: "none"
  });
  await worker.setParameters({ tessedit_pageseg_mode: engine.PSM.AUTO, user_defined_dpi: "200" });
  return worker;
}

export function recognizePdfPage(book, chapter) {
  const job = queue.then(async () => {
    const image = document.createElement("canvas");
    try {
      await renderPdfPage(book, chapter + 1, image, 1500, new AbortController().signal);
      const current = await getWorker();
      const result = await current.recognize(image, {}, { blocks: true });
      return layoutFromOcr(result.data, image.width, image.height);
    } catch {
      await worker?.terminate().catch(() => {});
      worker = null;
      throw new Error("本机文字识别失败，请稍后重试。");
    } finally {
      image.width = 1;
      image.height = 1;
    }
  });
  queue = job.catch(() => {});
  return job;
}
