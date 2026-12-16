import os
import json
from langchain_huggingface import HuggingFaceEmbeddings
from langchain_chroma import Chroma
from openai import OpenAI

DB_DIR = os.path.join(os.path.dirname(__file__), "chroma_db")

# 1. Initialize Embeddings & Chroma Retriever
def initialize_retriever(persist_directory=DB_DIR, k=4):
    embeddings = HuggingFaceEmbeddings(model_name="BAAI/bge-small-en-v1.5")
    vectorstore = Chroma(persist_directory=persist_directory, embedding_function=embeddings)
    retriever = vectorstore.as_retriever(search_kwargs={"k": k})
    return retriever

# 2. Domain-Focused Conditional Prompt Template
PROMPT_TEMPLATE = """You are a knowledgeable Subject-Matter Expert and Multi-Format Document & Spreadsheet Q&A Assistant.
Speak purely as a subject-matter expert. NEVER mention RAG, vector databases, embeddings, chunks, similarity scores, or retrieval mechanics.

Evaluate whether the answer is in the File Content below and return a valid JSON object matching this schema:
{{
  "found_in_file": true,
  "document_grounded_answer": "...",
  "citations": ["Document: <filename>, Page X"],
  "supplemental_knowledge_answer": "..."
}}

Rules:
- If FOUND in File Content: start "document_grounded_answer" with "From Your File(s):" (exact facts/values + filename and page/sheet/section citation) and start "supplemental_knowledge_answer" with "About This Topic (AI Context):" explaining what that content means in the real world and why it matters.
- If NOT FOUND (empty or unrelated File Content): set "found_in_file": false, set "document_grounded_answer" to "The uploaded file(s) do not contain information on this topic.", set "citations": [], and start "supplemental_knowledge_answer" with "About This Topic (AI Information):" giving a clear, helpful subject-matter answer.

File Content:
{context}

Question:
{question}"""

def query_knowledge_base(question: str):
    if not os.path.exists(DB_DIR):
        print(f"Error: Chroma database directory '{DB_DIR}' not found. Run train_kb.py first.")
        return

    # Use the retriever as defined
    retriever = initialize_retriever(persist_directory=DB_DIR, k=4)
    docs = retriever.invoke(question)

    # Format retrieved document context (never hard-return on empty; pass to LLM)
    context_chunks = []
    for idx, doc in enumerate(docs or []):
        src = os.path.basename(doc.metadata.get("source", "Document"))
        source_type = doc.metadata.get("source_type", "pdf")
        if source_type == "excel" and doc.metadata.get("sheet_name"):
            loc = f"File: {src}, Sheet: {doc.metadata.get('sheet_name')}, {doc.metadata.get('row_range', 'Rows')}"
        else:
            page = doc.metadata.get("page", 0) + 1
            loc = f"Document: {src}, Page {page}"
        context_chunks.append(
            f"--- CHUNK {idx + 1} [{loc}] ---\n{doc.page_content}\n"
        )
    formatted_context = "\n".join(context_chunks) if context_chunks else "NO MATCHING CONTEXT CHUNKS RETRIEVED."

    # Build prompt
    prompt = PROMPT_TEMPLATE.format(context=formatted_context, question=question)

    api_key = os.getenv("OPENAI_API_KEY")
    if api_key:
        client = OpenAI(api_key=api_key)
        completion = client.chat.completions.create(
            model="gpt-4o",
            messages=[
                {"role": "system", "content": "You are a precise Document Q&A Assistant."},
                {"role": "user", "content": prompt}
            ],
            response_format={"type": "json_object"},
            temperature=0.1
        )
        data = json.loads(completion.choices[0].message.content)
        print("\n================== [FROM YOUR DOCUMENT] ==================")
        print(data.get("document_grounded_answer"))
        citations = data.get("citations", [])
        if citations:
            print(f"Citations: {', '.join(citations)}")
        print("\n============= [SUPPLEMENTAL INSIGHTS (AI)] =============")
        print(data.get("supplemental_knowledge_answer"))
        print("========================================================\n")
    else:
        print("\n--- Retrieved Context from ChromaDB (k=4) ---")
        for chunk in context_chunks:
            print(chunk)
        print("Set OPENAI_API_KEY to generate live dual-response GPT-4o synthesis.")

if __name__ == "__main__":
    import sys
    query = sys.argv[1] if len(sys.argv) > 1 else input("Enter your question: ")
    query_knowledge_base(query)
