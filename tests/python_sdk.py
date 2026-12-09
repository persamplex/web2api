import os
from openai import DefaultHttpxClient, OpenAI

client = OpenAI(
    base_url=os.environ["WEB2API_TEST_ADDRESS"],
    api_key=os.environ["WEB2API_TEST_KEY"],
    http_client=DefaultHttpxClient(trust_env=False),
)
assert client.models.list().data[0].id == "relay-echo"
chat = client.chat.completions.create(
    model="relay-echo", messages=[{"role": "user", "content": "Python contract"}]
)
assert chat.choices[0].message.content == "Fixture reply received."
events = client.responses.create(model="relay-echo", input="Python stream", stream=True, store=False)
assert "".join(event.delta for event in events if event.type == "response.output_text.delta") == "Fixture reply received."
