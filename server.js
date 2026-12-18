import express from "express";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const app = express();
const exec = promisify(execFile);
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.DOWNLOADER_API_KEY;

let active = 0;
const MAX_ACTIVE = 2;
const MAX_SIZE = 200 * 1024 * 1024;

function authorized(req, res, next) {
  if (!API_KEY || req.headers["x-api-key"] !== API_KEY) {
    return res.status(401).json({
      success: false,
      error: "Invalid API key"
    });
  }
  next();
}

function validYouTubeUrl(value) {
  try {
    const url = new URL(value);
    return [
      "youtube.com",
      "www.youtube.com",
      "m.youtube.com",
      "music.youtube.com",
      "youtu.be"
    ].includes(url.hostname);
  } catch {
    return false;
  }
}

async function createCookieFile(directory) {
  const cookies = process.env.YOUTUBE_COOKIES;

  if (!cookies || !cookies.trim()) {
    throw new Error("YOUTUBE_COOKIES is missing in Render Environment.");
  }

  const cookieFile = path.join(directory, "cookies.txt");

  await writeFile(
    cookieFile,
    cookies.trim() + "\n",
    { encoding: "utf8", mode: 0o600 }
  );

  return cookieFile;
}

app.get("/health", (req, res) => {
  res.json({
    success: true,
    service: "RAEES YT DOWNLOADER"
  });
});

app.get("/api/search", authorized, async (req, res) => {
  const query = String(req.query.q || "").trim();

  if (!query || query.length > 200) {
    return res.status(400).json({
      success: false,
      error: "Search query required (max 200 characters)"
    });
  }

  let directory;

  try {
    directory = await mkdtemp(path.join(os.tmpdir(), "raees-search-"));
    const cookieFile = await createCookieFile(directory);

    const { stdout } = await exec("yt-dlp", [
      "--cookies", cookieFile,
      "--dump-single-json",
      "--no-warnings",
      "--flat-playlist",
      "ytsearch1:" + query
    ], {
      timeout: 120000,
      maxBuffer: 8 * 1024 * 1024
    });

    const result = JSON.parse(stdout);
    const item = result.entries?.[0];

    if (!item) {
      return res.status(404).json({
        success: false,
        error: "No YouTube result found"
      });
    }

    const videoUrl = item.url?.startsWith("http")
      ? item.url
      : "https://www.youtube.com/watch?v=" + item.id;

    res.json({
      success: true,
      data: {
        title: item.title,
        url: videoUrl,
        duration: item.duration || null,
        uploader: item.uploader || item.channel || null
      }
    });

  } catch (error) {
    console.error("SEARCH ERROR:", error.message);

    res.status(500).json({
      success: false,
      error: error.message
    });

  } finally {
    if (directory) {
      await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }
});

app.get("/api/info", authorized, async (req, res) => {
  const url = String(req.query.url || "");

  if (!validYouTubeUrl(url)) {
    return res.status(400).json({
      success: false,
      error: "Valid YouTube URL required"
    });
  }

  let directory;

  try {
    directory = await mkdtemp(path.join(os.tmpdir(), "raees-info-"));
    const cookieFile = await createCookieFile(directory);

    const { stdout } = await exec("yt-dlp", [
      "--cookies", cookieFile,
      "--dump-single-json",
      "--no-warnings",
      "--no-playlist",
      url
    ], {
      timeout: 120000,
      maxBuffer: 8 * 1024 * 1024
    });

    const info = JSON.parse(stdout);

    res.json({
      success: true,
      data: {
        title: info.title,
        duration: info.duration,
        thumbnail: info.thumbnail,
        uploader: info.uploader,
        webpage_url: info.webpage_url
      }
    });

  } catch (error) {
    console.error("INFO ERROR:", error.message);

    res.status(500).json({
      success: false,
      error: error.message
    });

  } finally {
    if (directory) {
      await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }
});

app.get("/api/download", authorized, async (req, res) => {
  const url = String(req.query.url || "");
  const format = String(req.query.format || "mp3").toLowerCase();

  if (!validYouTubeUrl(url)) {
    return res.status(400).json({
      success: false,
      error: "Valid YouTube URL required"
    });
  }

  if (!["mp3", "mp4"].includes(format)) {
    return res.status(400).json({
      success: false,
      error: "Format must be mp3 or mp4"
    });
  }

  if (active >= MAX_ACTIVE) {
    return res.status(429).json({
      success: false,
      error: "Downloader is busy. Try again later."
    });
  }

  active++;
  let directory;

  try {
    directory = await mkdtemp(path.join(os.tmpdir(), "raees-yt-"));

    const cookieFile = await createCookieFile(directory);
    const output = path.join(directory, "%(title).100B.%(ext)s");

    const args = [
      "--cookies", cookieFile,
      "--no-playlist",
      "--no-warnings",
      "--restrict-filenames",
      "--no-part",
      "-o", output
    ];

    if (format === "mp3") {
      args.push(
        "-x",
        "--audio-format", "mp3",
        "--audio-quality", "5"
      );
    } else {
      args.push(
        "-f", "bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/b",
        "--merge-output-format", "mp4"
      );
    }

    args.push(url);

    await new Promise((resolve, reject) => {
      const child = spawn("yt-dlp", args);
      let errorText = "";

      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("Download timeout"));
      }, 8 * 60 * 1000);

      child.stderr.on("data", chunk => {
        errorText = (errorText + chunk.toString()).slice(-5000);
      });

      child.on("error", error => {
        clearTimeout(timer);
        reject(error);
      });

      child.on("close", code => {
        clearTimeout(timer);

        if (code === 0) {
          resolve();
        } else {
          reject(new Error(errorText || "Download failed"));
        }
      });
    });

    const files = await readdir(directory);

    const filename = files.find(name =>
      name.toLowerCase().endsWith(`.${format}`)
    );

    if (!filename) {
      throw new Error("Downloaded file not found");
    }

    const file = path.join(directory, filename);
    const details = await stat(file);

    if (details.size > MAX_SIZE) {
      throw new Error("File exceeds 200 MB limit");
    }

    res.download(file, filename, async error => {
      if (error) {
        console.error("SEND FILE ERROR:", error.message);
      }

      await rm(directory, {
        recursive: true,
        force: true
      }).catch(() => {});
    });

  } catch (error) {
    console.error("DOWNLOAD ERROR:", error.message);

    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        error: error.message
      });
    }

  } finally {
    active--;

    if (directory) {
      setTimeout(() => {
        rm(directory, {
          recursive: true,
          force: true
        }).catch(() => {});
      }, 60000);
    }
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`RAEES Downloader running on port ${PORT}`);
});
