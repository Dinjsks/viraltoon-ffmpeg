
const express = require("express");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");
const { promisify } = require("util");

const app = express();
const PORT = process.env.PORT || 10000;
const API_KEY = process.env.RENDER_API_KEY;

const ROOT = "/tmp/viraltoon";
const INPUT = path.join(ROOT, "input");
const OUTPUT = path.join(ROOT, "output");

fs.mkdirSync(INPUT, { recursive: true });
fs.mkdirSync(OUTPUT, { recursive: true });

const upload = multer({
  dest: INPUT,
  limits: {
    fileSize: 20 * 1024 * 1024,
    files: 31
  },
  fileFilter: (req, file, cb) => {
    const allowedImages = [
      "image/jpeg",
      "image/png",
      "image/webp"
    ];

    if (
      file.fieldname === "images" &&
      allowedImages.includes(file.mimetype)
    ) return cb(null, true);

    if (
      file.fieldname === "audio" &&
      ["audio/mpeg", "audio/wav", "audio/mp4", "audio/x-wav"].includes(file.mimetype)
    ) return cb(null, true);

    cb(new Error("Formato de arquivo não permitido."));
  }
});

const execFileAsync = promisify(execFile);

function authenticate(req, res, next) {
  if (!API_KEY || req.headers["x-api-key"] !== API_KEY) {
    return res.status(401).json({
      error: "Chave de API inválida ou não configurada."
    });
  }
  next();
}

function runFFmpeg(args) {
  return new Promise((resolve, reject) => {
    const process = spawn("ffmpeg", args);
    let errorOutput = "";

    process.stderr.on("data", data => {
      errorOutput += data.toString();
    });

    process.on("error", reject);

    process.on("close", code => {
      if (code === 0) resolve();
      else reject(new Error(errorOutput.slice(-3000)));
    });
  });
}

app.get("/", (req, res) => {
  res.json({
    name: "VIRALTOON AI FFmpeg Server",
    status: "online"
  });
});

app.get("/health", (req, res) => {
  res.json({
    status: "healthy",
    ffmpeg: "available"
  });
});

app.post(
  "/render",
  authenticate,
  upload.fields([
    { name: "images", maxCount: 30 },
    { name: "audio", maxCount: 1 }
  ]),
  async (req, res) => {
    const files = [
      ...(req.files?.images || []),
      ...(req.files?.audio || [])
    ];

    try {
      const images = req.files?.images || [];
      const audio = req.files?.audio?.[0];

      if (images.length < 1 || !audio) {
        return res.status(400).json({
          error: "Envie pelo menos uma imagem e um arquivo de áudio."
        });
      }

      const id = crypto.randomUUID();
      const outputFile = path.join(OUTPUT, `${id}.mp4`);
      const listFile = path.join(INPUT, `${id}.txt`);

      const { stdout } = await execFileAsync("ffprobe", [
        "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        audio.path
      ]);

      const audioDuration = Number(stdout.trim());

      if (!Number.isFinite(audioDuration) || audioDuration <= 0) {
        throw new Error("Não foi possível identificar a duração do áudio.");
      }

      const sceneDuration = audioDuration / images.length;

      const escapePath = p =>
        path.resolve(p).replace(/'/g, "'\\''");

      let concat = "";

      for (const image of images) {
        concat += `file '${escapePath(image.path)}'\n`;
        concat += `duration ${sceneDuration}\n`;
      }

      concat += `file '${escapePath(images[images.length - 1].path)}'\n`;

      fs.writeFileSync(listFile, concat);

      await runFFmpeg([
        "-y",
        "-f", "concat",
        "-safe", "0",
        "-i", listFile,
        "-i", audio.path,
        "-map", "0:v:0",
        "-map", "1:a:0",
        "-vf",
        "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,format=yuv420p,fps=30",
        "-c:v", "libx264",
        "-preset", "ultrafast",
        "-c:a", "aac",
        "-b:a", "128k",
        "-shortest",
        "-movflags", "+faststart",
        outputFile
      ]);

      res.json({
        status: "completed",
        video_id: id,
        download_url: `/download/${id}`
      });

    } catch (error) {
      console.error(error);
      res.status(500).json({
        error: "Falha na renderização.",
        details: error.message
      });
    } finally {
      files.forEach(file => {
        fs.unlink(file.path, () => {});
      });
    }
  }
);

app.get("/download/:id", authenticate, (req, res) => {
  if (!/^[a-f0-9-]{36}$/i.test(req.params.id)) {
    return res.status(400).json({ error: "ID inválido." });
  }

  const file = path.join(OUTPUT, `${req.params.id}.mp4`);

  if (!fs.existsSync(file)) {
    return res.status(404).json({
      error: "Vídeo não encontrado ou armazenamento temporário expirado."
    });
  }

  res.download(file, "viraltoon-video.mp4");
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`VIRALTOON FFmpeg server running on port ${PORT}`);
});
