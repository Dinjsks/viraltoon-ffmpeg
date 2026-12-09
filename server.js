
const express = require("express");
const cors = require("cors");
const multer = require("multer");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");
const { promisify } = require("util");

const app = express();
const PORT = process.env.PORT || 10000;
const API_KEY = process.env.RENDER_API_KEY;
const execFileAsync = promisify(execFile);

const OUTPUT_DIR = path.join(os.tmpdir(), "viraltoon-output");

fs.mkdirSync(OUTPUT_DIR, { recursive: true });

// CORS
app.use(cors({
  origin: [
    "https://hoppscotch.io",
    "https://www.hoppscotch.io"
  ],
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "x-api-key"]
}));

app.options("*", cors());

// Upload configuration
const upload = multer({
  dest: os.tmpdir(),
  limits: {
    fileSize: 20 * 1024 * 1024,
    files: 31
  },
  fileFilter: (req, file, cb) => {
    const imageTypes = [
      "image/jpeg",
      "image/png",
      "image/webp"
    ];

    const audioTypes = [
      "audio/mpeg",
      "audio/wav",
      "audio/x-wav",
      "audio/mp4",
      "audio/aac"
    ];

    if (
      file.fieldname === "images" &&
      imageTypes.includes(file.mimetype)
    ) return cb(null, true);

    if (
      file.fieldname === "audio" &&
      audioTypes.includes(file.mimetype)
    ) return cb(null, true);

    cb(new Error("Formato de arquivo não permitido."));
  }
});

// Authentication
function authenticate(req, res, next) {
  if (!API_KEY) {
    return res.status(503).json({
      error: "RENDER_API_KEY não configurada."
    });
  }

  if (req.headers["x-api-key"] !== API_KEY) {
    return res.status(401).json({
      error: "Chave de API inválida."
    });
  }

  next();
}

// FFmpeg execution
function runFFmpeg(args) {
  return new Promise((resolve, reject) => {
    const process = spawn("ffmpeg", args);
    let errorOutput = "";

    process.stderr.on("data", data => {
      errorOutput += data.toString();
    });

    process.on("error", reject);

    process.on("close", code => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(errorOutput.slice(-3000)));
      }
    });
  });
}

// Home
app.get("/", (req, res) => {
  res.json({
    name: "VIRALTOON AI FFmpeg Server",
    status: "online"
  });
});

// Real FFmpeg health check
app.get("/health", async (req, res) => {
  try {
    const { stdout } = await execFileAsync(
      "ffmpeg",
      ["-version"],
      { timeout: 10000 }
    );

    res.json({
      status: "healthy",
      ffmpeg: "available",
      version: stdout.split("\n")[0]
    });
  } catch (error) {
    res.status(503).json({
      status: "unhealthy",
      ffmpeg: "unavailable",
      error: error.message
    });
  }
});

// Video rendering
app.post(
  "/render",
  authenticate,
  upload.fields([
    { name: "images", maxCount: 30 },
    { name: "audio", maxCount: 1 }
  ]),
  async (req, res) => {
    const images = req.files?.images || [];
    const audio = req.files?.audio?.[0];

    const uploadedFiles = [
      ...images,
      ...(audio ? [audio] : [])
    ];

    let workDir;
    let outputFile;

    try {
      if (images.length < 1 || !audio) {
        return res.status(400).json({
          error: "Envie pelo menos uma imagem e um áudio."
        });
      }

      workDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "viraltoon-job-")
      );

      const videoId = crypto.randomUUID();

      outputFile = path.join(
        OUTPUT_DIR,
        `${videoId}.mp4`
      );

      const { stdout } = await execFileAsync("ffprobe", [
        "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        audio.path
      ], { timeout: 15000 });

      const duration = Number(stdout.trim());

      if (!Number.isFinite(duration) || duration <= 0) {
        throw new Error("Duração do áudio inválida.");
      }

      const sceneDuration = duration / images.length;
      const listFile = path.join(workDir, "scenes.txt");

      let concatList = "";

      for (const image of images) {
        concatList += `file '${image.path}'\n`;
        concatList += `duration ${sceneDuration}\n`;
      }

      concatList += `file '${images[images.length - 1].path}'\n`;

      fs.writeFileSync(listFile, concatList);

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
        "-t", String(duration),
        "-movflags", "+faststart",
        outputFile
      ]);

      const stats = fs.statSync(outputFile);

      res.json({
        status: "completed",
        video_id: videoId,
        file_size: stats.size,
        download_url: `/download/${videoId}`
      });

    } catch (error) {
      console.error("Render error:", error);

      if (outputFile) {
        fs.unlink(outputFile, () => {});
      }

      res.status(500).json({
        error: "Falha na renderização.",
        details: error.message
      });

    } finally {
      for (const file of uploadedFiles) {
        fs.unlink(file.path, () => {});
      }

      if (workDir) {
        fs.rm(workDir, {
          recursive: true,
          force: true
        }, () => {});
      }
    }
  }
);

// Download
app.get("/download/:id", authenticate, (req, res) => {
  const id = req.params.id;

  if (!/^[a-f0-9-]{36}$/i.test(id)) {
    return res.status(400).json({
      error: "ID inválido."
    });
  }

  const file = path.join(OUTPUT_DIR, `${id}.mp4`);

  if (!fs.existsSync(file)) {
    return res.status(404).json({
      error: "Vídeo não encontrado ou expirado."
    });
  }

  res.download(file, "viraltoon-video.mp4");
});

// Error handling
app.use((error, req, res, next) => {
  console.error(error);

  if (res.headersSent) return next(error);

  res.status(
    error instanceof multer.MulterError ? 400 : 500
  ).json({
    error: error.message || "Erro interno do servidor."
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(
    `VIRALTOON AI FFmpeg running on port ${PORT}`
  );
});
