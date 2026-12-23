namespace RefServer;

/// <summary>Counts what clients have executed, so tests notice a request that was repeated.</summary>
internal sealed class RequestCounts
{
    private int writes;
    private int calls;

    /// <summary>How often a client has written the variable Int64Array.</summary>
    public int Writes => Volatile.Read(ref writes);

    /// <summary>How often a client has called the method Add.</summary>
    public int Calls => Volatile.Read(ref calls);

    /// <summary>Counts a write of the variable Int64Array.</summary>
    public void AddWrite() => Interlocked.Increment(ref writes);

    /// <summary>Counts a call of the method Add.</summary>
    public void AddCall() => Interlocked.Increment(ref calls);
}
