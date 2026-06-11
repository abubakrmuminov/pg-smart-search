const fs = require('fs');

const ROWS = parseInt(process.env.ROWS) || 1000000;
console.log(`🚀 Generating ${ROWS.toLocaleString()} rows into data/headlines.csv...`);
console.log('   Generating massive high-cardinality dictionary (100,000 words)...');

// 1. Generate a massive dictionary of "words" dynamically
const DICT_SIZE = 100000;
const dictionary = [];
const syllables = ['ba', 'co', 're', 'po', 'ma', 'ti', 'la', 'se', 'no', 'di', 'ku', 'ru', 'mo', 'na'];

for (let i = 0; i < DICT_SIZE; i++) {
    // A word is 2 to 5 syllables
    const numSyllables = 2 + Math.floor(Math.random() * 4);
    let word = '';
    for (let s = 0; s < numSyllables; s++) {
        word += syllables[Math.floor(Math.random() * syllables.length)];
    }
    // Add unique hash to practically guarantee uniqueness and large cardinality
    word += i.toString(36);
    dictionary.push(word);
}

// 2. Add some realistic keywords to search for
const TARGET_KEYWORDS = ['Great', 'AI', 'Impacts', 'PostgreSQL', 'Search', 'Future', 'Tech'];

const stream = fs.createWriteStream('data/headlines.csv');
stream.write('id,text,source\n');

for (let i = 1; i <= ROWS; i++) {
    // Sentence length: 8 to 15 words
    const sentenceLength = 8 + Math.floor(Math.random() * 8);
    const words = [];
    
    // Pick random words from huge dictionary
    for (let w = 0; w < sentenceLength; w++) {
        words.push(dictionary[Math.floor(Math.random() * dictionary.length)]);
    }

    // Every ~1000 rows, inject our target search query so there's something to find
    if (i % 1000 === 0) {
        TARGET_KEYWORDS.forEach(kw => words.splice(Math.floor(Math.random() * words.length), 0, kw));
    }
    
    const source = ['Reuters', 'BBC', 'CNN', 'AP', 'Al Jazeera'][i % 5];
    const text = words.join(' ');
    
    stream.write(`${i},"${text}",${source}\n`);
    
    if (i % 100000 === 0) {
        process.stdout.write('.');
    }
}

stream.end();
console.log('\n✅ Realistic data generation complete. Lexicon size > 100,000.');
