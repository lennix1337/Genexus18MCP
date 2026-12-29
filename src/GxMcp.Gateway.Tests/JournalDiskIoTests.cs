using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    public sealed class JournalDiskIoTests : IDisposable
    {
        private readonly string _directory = Path.Combine(
            Path.GetTempPath(),
            "gxmcp-journal-disk-io-" + Guid.NewGuid().ToString("N"));

        public void Dispose()
        {
            try
            {
                if (Directory.Exists(_directory))
                    Directory.Delete(_directory, recursive: true);
            }
            catch
            {
            }
        }

        [Fact]
        public async Task AcquireLeaseAsyncCreatesParentDirectoryAndHoldsExclusiveLock()
        {
            string journalPath = Path.Combine(_directory, "nested", "journal.json");

            await using var lease = await JournalDiskIo.AcquireLeaseAsync(
                journalPath,
                TimeSpan.FromMilliseconds(200));

            Assert.True(File.Exists(journalPath + ".lock"));
            Assert.Throws<IOException>(() =>
                new FileStream(journalPath + ".lock", FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None));
        }

        [Fact]
        public async Task AcquireLeaseAsyncRetriesOnSharingViolationAndSucceedsAfterRelease()
        {
            Directory.CreateDirectory(_directory);
            string journalPath = Path.Combine(_directory, "retry.json");
            string lockPath = journalPath + ".lock";

            var holder = new FileStream(lockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            Task releaseTask = Task.Run(async () =>
            {
                await Task.Delay(50).ConfigureAwait(false);
                await holder.DisposeAsync().ConfigureAwait(false);
            });

            await using var lease = await JournalDiskIo.AcquireLeaseAsync(
                journalPath,
                TimeSpan.FromSeconds(2),
                retryDelayMs: 10);

            await releaseTask;
            Assert.NotNull(lease);
        }

        [Theory]
        [InlineData(FileShare.None)]
        [InlineData(FileShare.ReadWrite)]
        public async Task AcquireLeaseAsyncThrowsJournalLeaseBusyExceptionWhenClockExpires(FileShare peerShare)
        {
            Directory.CreateDirectory(_directory);
            string journalPath = Path.Combine(_directory, "busy-" + peerShare + ".json");
            string lockPath = journalPath + ".lock";
            var budget = TimeSpan.FromMilliseconds(500);
            var clock = new AdvancingClock(budget);

            await using (new FileStream(lockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, peerShare))
            {
                await Assert.ThrowsAsync<JournalLeaseBusyException>(() =>
                    JournalDiskIo.AcquireLeaseAsync(journalPath, budget, CancellationToken.None, clock, retryDelayMs: 5));
            }
        }

        [Fact]
        public async Task AcquireLeaseAsyncHonorsCancellationWhileWaiting()
        {
            Directory.CreateDirectory(_directory);
            string journalPath = Path.Combine(_directory, "cancel.json");
            string lockPath = journalPath + ".lock";
            using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(40));

            await using (new FileStream(lockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None))
            {
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
                    JournalDiskIo.AcquireLeaseAsync(journalPath, TimeSpan.FromSeconds(5), cts.Token, retryDelayMs: 10));
            }
        }

        [Fact]
        public async Task CommitTemporaryFileAsyncCreatesAndOverwritesDestination()
        {
            Directory.CreateDirectory(_directory);
            string destination = Path.Combine(_directory, "journal.json");
            string firstTemp = destination + ".tmp-1";
            string secondTemp = destination + ".tmp-2";

            await File.WriteAllTextAsync(firstTemp, "{\"version\":1}");
            await JournalDiskIo.CommitTemporaryFileAsync(firstTemp, destination);

            Assert.False(File.Exists(firstTemp));
            Assert.Equal("{\"version\":1}", await File.ReadAllTextAsync(destination));

            await File.WriteAllTextAsync(secondTemp, "{\"version\":2}");
            await JournalDiskIo.CommitTemporaryFileAsync(secondTemp, destination);

            Assert.False(File.Exists(secondTemp));
            Assert.Equal("{\"version\":2}", await File.ReadAllTextAsync(destination));
        }

        private sealed class AdvancingClock : IMonotonicClock
        {
            private readonly TimeSpan _step;
            private TimeSpan _now;

            internal AdvancingClock(TimeSpan step)
            {
                _step = step;
            }

            public TimeSpan Now
            {
                get
                {
                    var current = _now;
                    _now += _step;
                    return current;
                }
            }
        }
    }
}
