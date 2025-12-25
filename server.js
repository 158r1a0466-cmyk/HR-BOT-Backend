// server.js
const express = require('express');
const cors = require('cors');
const Groq = require('groq-sdk');
const pdf = require('pdf-parse');
const fetch = require('node-fetch');

const app = express();
app.use(cors());
app.use(express.json());

const groq = new Groq({
    apiKey: process.env.GROQ_API_KEY // Get free key from console.groq.com
});

// In-memory storage for document chunks (for POC)
let documentChunks = [];

// Endpoint to ingest PDFs from SharePoint
app.post('/api/ingest-documents', async (req, res) => {
    try {
        const { sharePointUrl, accessToken } = req.body;
        
        // Fetch PDF from SharePoint
        const response = await fetch(sharePointUrl, {
            headers: {
                'Authorization': `Bearer ${accessToken}`
            }
        });
        
        const arrayBuffer = await response.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);
        
        // Extract text from PDF
        const data = await pdf(buffer);
        const text = data.text;
        
        // Chunk the text
        const chunks = chunkText(text, 1500); // Groq has good context window
        
        // Store chunks with metadata
        chunks.forEach((chunk, index) => {
            documentChunks.push({
                id: `${Date.now()}_${index}`,
                content: chunk,
                documentName: req.body.documentName || 'Unknown',
                source: sharePointUrl
            });
        });
        
        res.json({ 
            success: true, 
            chunksCreated: chunks.length,
            message: 'Document ingested successfully'
        });
        
    } catch (error) {
        console.error('Error ingesting document:', error);
        res.status(500).json({ error: error.message });
    }
});

// Simple text chunking function
function chunkText(text, chunkSize) {
    const chunks = [];
    const paragraphs = text.split(/\n\n+/);
    let currentChunk = '';
    
    for (const paragraph of paragraphs) {
        if ((currentChunk + paragraph).length > chunkSize && currentChunk) {
            chunks.push(currentChunk.trim());
            currentChunk = paragraph;
        } else {
            currentChunk += '\n\n' + paragraph;
        }
    }
    
    if (currentChunk.trim()) {
        chunks.push(currentChunk.trim());
    }
    
    return chunks.filter(chunk => chunk.length > 50);
}

// Simple keyword-based search (for POC without vector DB)
function searchRelevantChunks(query, topK = 3) {
    const queryWords = query.toLowerCase().split(/\s+/);
    
    const scored = documentChunks.map(chunk => {
        const content = chunk.content.toLowerCase();
        let score = 0;
        
        queryWords.forEach(word => {
            const regex = new RegExp(word, 'gi');
            const matches = content.match(regex);
            if (matches) score += matches.length;
        });
        
        return { ...chunk, score };
    });
    
    return scored
        .filter(chunk => chunk.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, topK);
}

// Endpoint to chat with documents
app.post('/api/chat', async (req, res) => {
    try {
        const { query, conversationHistory = [] } = req.body;
        
        // Search for relevant chunks
        const relevantChunks = searchRelevantChunks(query, 3);
        
        // Build context from relevant chunks
        let context = '';
        if (relevantChunks.length > 0) {
            context = 'Relevant information from company documents:\n\n';
            relevantChunks.forEach((chunk, index) => {
                context += `[Document: ${chunk.documentName}]\n${chunk.content}\n\n`;
            });
        } else {
            context = 'No relevant information found in the company documents.\n\n';
        }
        
        // Prepare messages for Groq
        const messages = [
            {
                role: 'system',
                content: `You are a helpful HR assistant for the company. Answer questions based on the company documents provided. 
                
Rules:
- If the answer is in the documents, provide a clear and concise answer
- If the answer is not in the documents, politely say you don't have that information
- Always be professional and helpful
- Cite which document your answer comes from when possible

${context}`
            },
            ...conversationHistory.slice(-4), // Keep last 4 messages for context
            {
                role: 'user',
                content: query
            }
        ];
        
        // Call Groq API
        const completion = await groq.chat.completions.create({
            messages: messages,
            model: 'llama-3.3-70b-versatile', // Fast and accurate
            temperature: 0.5,
            max_tokens: 1024,
            top_p: 1
        });
        
        const answer = completion.choices[0].message.content;
        
        res.json({
            answer: answer,
            sources: relevantChunks.map(c => ({
                documentName: c.documentName,
                preview: c.content.substring(0, 150) + '...'
            }))
        });
        
    } catch (error) {
        console.error('Error in chat:', error);
        res.status(500).json({ error: error.message });
    }
});

// Get list of ingested documents
app.get('/api/documents', (req, res) => {
    const uniqueDocs = [...new Set(documentChunks.map(c => c.documentName))];
    res.json({
        documents: uniqueDocs,
        totalChunks: documentChunks.length
    });
});

// Clear all documents (for testing)
app.post('/api/clear-documents', (req, res) => {
    documentChunks = [];
    res.json({ success: true, message: 'All documents cleared' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});