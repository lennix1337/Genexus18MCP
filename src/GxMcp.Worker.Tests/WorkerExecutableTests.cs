using System;
using System.IO;
using Xunit;

namespace GxMcp.Worker.Tests
{
    public class WorkerExecutableTests
    {
        [Fact]
        public void WorkerExecutableIsLargeAddressAware()
        {
            string path = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "GxMcp.Worker.exe");
            using var reader = new BinaryReader(File.OpenRead(path));
            reader.BaseStream.Position = 0x3c; // DOS e_lfanew
            reader.BaseStream.Position = reader.ReadInt32();
            Assert.Equal(0x00004550u, reader.ReadUInt32()); // PE signature
            reader.BaseStream.Position += 18; // COFF Characteristics
            ushort characteristics = reader.ReadUInt16();

            Assert.True((characteristics & 0x20) != 0,
                $"GxMcp.Worker.exe PE Characteristics 0x{characteristics:X4} lack IMAGE_FILE_LARGE_ADDRESS_AWARE (0x0020).");
        }
    }
}
