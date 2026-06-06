// Minimal zero-dependency static server for local development:
//
//   npm run dev   ->   http://localhost:8000/
//
// Serves the multi-file app straight from the project root, which is the
// same layout GitHub Pages hosts. The build step (build.js) is only needed
// for the offline file:// bundle, not for running locally.

const http = require("http");
const fs = require("fs");
const path = require("path");

const port = 8000;

const contentTypes = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".css": "text/css"
};

const server = http.createServer((req, res) => {

    const urlPath = req.url === "/" ? "/index.html" : req.url;
    const filePath = path.join(__dirname, urlPath);

    fs.readFile(filePath, (err, data) => {

        if (err) {
            res.writeHead(404);
            res.end("not found");
            return;
        }

        const type =
            contentTypes[path.extname(filePath)] || "text/plain";

        res.writeHead(200, { "content-type": type });
        res.end(data);
    });
});

server.listen(port, () => {
    console.log("dev server: http://localhost:" + port + "/");
});
