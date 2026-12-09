import uvicorn

uvicorn.run("parse_file:app", host="0.0.0.0", port=8000, reload=False)
