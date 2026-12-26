"use strict";

const fs = require("fs");

// Reads a JSON file. The parser's own error quotes the text it stopped at,
// and these files can hold customer data, so the error names the file only.
module.exports = function readJSON(file) {
	const text = fs.readFileSync(file, "utf8");
	try {
		return JSON.parse(text);
	} catch (e) {
		throw new Error(file + " is not valid JSON");
	}
};
