# FileFlow

Send a file, and the rest happens in the background: its details and text are read, images get thumbnails and videos get a still. Everything can then be searched, even the words inside a document.

![The answer of the API for a PDF: its title, its number of pages and the text found inside](docs/document.png)

## How it works

1. **The API** checks the type and size of each file, stores it in MinIO, records it in PostgreSQL and adds jobs to a queue. Then it answers.
2. **Redis**, with Bull, holds the jobs until a worker is free. There is one queue for each kind of work: metadata, thumbnails and videos.
3. **The worker** is a separate process. It uses Apache Tika for the details and text, Sharp for the thumbnails and FFmpeg for the videos.
4. **The results** go to PostgreSQL, and the previews to a bucket of their own.

A job that fails is tried up to three times, with a longer pause before each new try. The same file sent twice is recognised by its SHA-256 hash and stored once.

## Start it

You need Docker with Compose. The first start downloads about 1 GB.

```bash
git clone https://github.com/KabsiMontassar/IFPP-Intelligent-File-Processing-Pipeline.git
cd IFPP-Intelligent-File-Processing-Pipeline
docker compose up -d --build --wait
```

Send a file, then search for a word that is inside it:

```bash
curl -F "files=@report.pdf" http://localhost:3000/api/v1/files/upload
curl "http://localhost:3000/api/v1/files/search?q=budget"
```

## API

| Method | Address | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/files/upload` | Up to 10 files of 100 MB each, in the field `files` |
| `GET` | `/api/v1/files/search` | `q`, `mimeType`, `status`, `dateFrom`, `dateTo`, `sortBy`, `sortOrder`, `limit`, `offset` |
| `GET` | `/api/v1/files/:id` | Details, text, and links to the previews |
| `GET` | `/api/v1/files/:id/download` | A link to download the file, valid for an hour |
| `GET` | `/api/v1/files/:id/stream` | The file itself |
| `DELETE` | `/api/v1/files/:id` | Erases the file, its previews and its text. Only its name and dates stay, marked as deleted |
| `GET` | `/health` | The state of PostgreSQL, Redis and MinIO |

**Types accepted (25):** pdf, doc, docx, xls, xlsx, ppt, pptx, txt, csv, json, xml, jpg, jpeg, png, gif, tiff, mp4, avi, mov, wmv, flv, webm, mp3, wav, flac.

## Work on the code

You need Node.js 20 or later, and FFmpeg.

```bash
npm ci
cp .env.example .env
docker compose stop fileflow-api fileflow-worker
docker compose up -d postgres redis minio tika
npm run dev      # the API
npm run worker   # the worker, in another terminal
npm test
```

## Before using it for real

This is a demonstration. There is no sign-in: whoever reaches the API can read and delete every file, so Docker opens it on your machine only. The passwords in `docker-compose.yml` are public, so change them. The type of a file comes from its extension, not its content.
