import os
from pathlib import Path
import sys
import tempfile
import unittest

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


class MCPProtocolTests(unittest.IsolatedAsyncioTestCase):
    async def test_stdio_initialize_list_and_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "ProfilesV2").mkdir()
            env = dict(os.environ, ULANZI_DATA_DIR=str(root), ULANZI_MCP_BACKUPS=str(root / "backups"))
            params = StdioServerParameters(command=sys.executable, args=[str(Path(__file__).parent / "server.py")], env=env)
            async with stdio_client(params) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    tools = await session.list_tools()
                    self.assertIn("set_button_title", {tool.name for tool in tools.tools})
                    response = await session.call_tool("list_profiles", {})
                    self.assertFalse(response.isError)
                    self.assertEqual(response.structuredContent["result"], [])


if __name__ == "__main__":
    unittest.main()
